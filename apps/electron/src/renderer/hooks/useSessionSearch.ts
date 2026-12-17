import { useState, useCallback, useEffect, useRef, useMemo } from "react"
import { useAtomValue } from "jotai"
import { startOfDay } from "date-fns"

import { searchLog } from "@/lib/logger"
import { parseLabelEntry, matchesLabelFilter } from "@craft-agent/shared/labels"
import type { LabelConfig } from "@craft-agent/shared/labels"
import { fuzzyScore } from "@craft-agent/shared/search"
import { getSessionTitle, getSessionStatus } from "@/utils/session"
import { buildSessionFamilies, flatRow, flattenFamilies, type SessionFamily, type SessionListRow } from "@/utils/session-tree"
import type { SessionMeta } from "@/atoms/sessions"
import type { ViewConfig } from "@craft-agent/shared/views"
import type { SessionFilter } from "@/contexts/NavigationContext"
import { inPrimaryFilter, isPrivateSession } from "@/utils/session-buckets"
import { isPrivateUnlockedFor, privateUnlockedWorkspacesAtom } from "@/atoms/private-sessions"
import type { SessionSearchResult } from "../../shared/types"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const INITIAL_DISPLAY_LIMIT = 50
const BATCH_SIZE = 50
const MAX_SEARCH_RESULTS = 100
const NO_COLLAPSED_FAMILIES: ReadonlySet<string> = new Set()

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Filter mode for tri-state filtering: include shows only matching, exclude hides matching */
export type FilterMode = 'include' | 'exclude'

export interface ContentSearchResult {
  matchCount: number
  snippet: string
}

/** Metadata for a collapsed group — emitted by the data pipeline so the renderer can show header-only groups */
export interface CollapsedGroupMeta {
  key: string
  count: number
}

export type SessionGroupingMode = 'date' | 'status' | 'unread'

export interface UseSessionSearchOptions {
  items: SessionMeta[]
  searchActive: boolean
  searchQuery: string
  workspaceId?: string
  currentFilter?: SessionFilter
  /** Id of the project behind a `project` filter */
  projectId?: string
  evaluateViews?: (meta: SessionMeta) => ViewConfig[]
  statusFilter?: Map<string, FilterMode>
  labelFilterMap?: Map<string, FilterMode>
  /** Workspace label tree — label filters match descendants through it (shared matchesLabelFilter). */
  labelConfigs?: LabelConfig[]
  /** Collapsed group keys — collapsed items are excluded from pagination and rows */
  collapsedGroups?: Set<string>
  /** Sessions whose sub-sessions are hidden */
  collapsedFamilies?: ReadonlySet<string>
  /** Grouping mode — needed to compute group keys for collapse-aware pagination */
  groupingMode?: SessionGroupingMode
  /** Ref to the ScrollArea viewport element — used for scroll-based pagination */
  scrollViewportRef?: React.RefObject<HTMLDivElement>
}

export interface UseSessionSearchResult {
  // Search state
  isSearchMode: boolean
  highlightQuery: string | undefined
  isSearchingContent: boolean
  /** Whether the search service is unavailable (e.g. ripgrep not found on remote server) */
  isSearchUnavailable: boolean
  /** Raw content search results — needed by SessionItem for `chatMatchCount` */
  contentSearchResults: Map<string, ContentSearchResult>

  // Filtered + grouped results
  matchingFilterItems: SessionMeta[]
  otherResultItems: SessionMeta[]
  exceededSearchLimit: boolean

  // Render-ready outputs
  /** Visible rows: the paginated families minus the sessions under collapsed rows, or the flat search results */
  rows: SessionListRow[]
  /** Every family of the filtered list, paginated or not (empty in search mode) */
  families: SessionFamily[]

  // Pagination
  hasMore: boolean
  /** Metadata for collapsed groups (key + item count) — used to build header-only placeholder groups */
  collapsedGroupsMeta: CollapsedGroupMeta[]

  // Refs
  searchInputRef: React.RefObject<HTMLInputElement>
}

// ---------------------------------------------------------------------------
// Pure helpers (moved from SessionList)
// ---------------------------------------------------------------------------

function getCollapseGroupKey(item: SessionMeta, groupingMode?: SessionGroupingMode): string {
  if (groupingMode === 'status') return `status-${getSessionStatus(item)}`
  if (groupingMode === 'unread') return item.hasUnread ? 'unread-yes' : 'unread-no'
  return startOfDay(new Date(item.lastMessageAt || 0)).toISOString()
}

/**
 * Date groups follow the newest-first order of the list, so one global window that grows on
 * scroll shows every group in turn. Status and unread groups don't: an old To-do sits
 * past the window and vanished from its group until the user scrolled far enough (#501). Those
 * modes window each group separately, so small groups show in full and big ones (Done) stay
 * bounded; `displayLimit` still grows on scroll.
 */
function paginatesPerGroup(groupingMode?: SessionGroupingMode): boolean {
  return groupingMode === 'status' || groupingMode === 'unread'
}

/** How many sessions an item stands for (a family view: the family's size) */
type WeightOf = (item: SessionMeta) => number
const ONE_SESSION: WeightOf = () => 1

/**
 * Items up to `limit` sessions, or up to `limit` sessions of each group. An item is never split:
 * the one that crosses the limit is shown whole. Keeps the order of `items`.
 */
function windowItems(
  items: SessionMeta[],
  limit: number,
  groupingMode: SessionGroupingMode | undefined,
  weightOf: WeightOf,
): { visible: SessionMeta[]; hasMore: boolean } {
  const perGroup = paginatesPerGroup(groupingMode)
  const shownPerGroup = new Map<string, number>()
  const visible: SessionMeta[] = []
  let hasMore = false
  for (const item of items) {
    const key = perGroup ? getCollapseGroupKey(item, groupingMode) : ''
    const shown = shownPerGroup.get(key) ?? 0
    if (shown < limit) {
      visible.push(item)
      shownPerGroup.set(key, shown + weightOf(item))
    } else {
      hasMore = true
      if (!perGroup) break
    }
  }
  return { visible, hasMore }
}

export interface CollapsedPaginationResult {
  paginatedItems: SessionMeta[]
  hasMore: boolean
  collapsedGroupsMeta: CollapsedGroupMeta[]
}

/** `weightOf` counts sessions per item, for family views; collapsed-group counts are in sessions too. */
export function computeCollapsedPagination(
  items: SessionMeta[],
  displayLimit: number,
  collapsedGroups?: Set<string>,
  groupingMode?: SessionGroupingMode,
  weightOf: WeightOf = ONE_SESSION,
): CollapsedPaginationResult {
  const effectiveCollapsedKeys = new Set<string>()
  if (collapsedGroups && collapsedGroups.size > 0) {
    const groupKeysInView = new Set(items.map(item => getCollapseGroupKey(item, groupingMode)))
    // Safety guard: don't allow collapse state to hide the entire list when only one
    // group exists in the current filtered view (there would be no meaningful collapse UX).
    if (groupKeysInView.size > 1) {
      for (const key of collapsedGroups) {
        if (groupKeysInView.has(key)) effectiveCollapsedKeys.add(key)
      }
    }
  }

  if (effectiveCollapsedKeys.size === 0) {
    const { visible, hasMore } = windowItems(items, displayLimit, groupingMode, weightOf)
    return { paginatedItems: visible, hasMore, collapsedGroupsMeta: [] }
  }

  const expandedItems: SessionMeta[] = []
  const collapsedCounts = new Map<string, number>()

  for (const item of items) {
    const groupKey = getCollapseGroupKey(item, groupingMode)

    if (effectiveCollapsedKeys.has(groupKey)) {
      collapsedCounts.set(groupKey, (collapsedCounts.get(groupKey) || 0) + weightOf(item))
    } else {
      expandedItems.push(item)
    }
  }

  const meta: CollapsedGroupMeta[] = Array.from(collapsedCounts.entries()).map(
    ([key, count]) => ({ key, count })
  )

  const { visible, hasMore } = windowItems(expandedItems, displayLimit, groupingMode, weightOf)
  return { paginatedItems: visible, hasMore, collapsedGroupsMeta: meta }
}

export interface FamilyPage {
  rows: SessionListRow[]
  hasMore: boolean
  collapsedGroupsMeta: CollapsedGroupMeta[]
}

/**
 * The list outside search: families are grouped and paginated whole, by their views, then
 * flattened into rows without the sessions under collapsed rows.
 */
export function paginateFamilies(
  families: SessionFamily[],
  displayLimit: number,
  collapsedGroups: Set<string> | undefined,
  groupingMode: SessionGroupingMode | undefined,
  collapsedFamilies: ReadonlySet<string>,
): FamilyPage {
  const familyById = new Map(families.map(family => [family.view.id, family]))
  const { paginatedItems, hasMore, collapsedGroupsMeta } = computeCollapsedPagination(
    families.map(family => family.view),
    displayLimit,
    collapsedGroups,
    groupingMode,
    view => familyById.get(view.id)!.members.length,
  )
  const rows = flattenFamilies(paginatedItems.map(view => familyById.get(view.id)!), collapsedFamilies)
  return { rows, hasMore, collapsedGroupsMeta }
}

interface FilterMatchOptions {
  evaluateViews?: (meta: SessionMeta) => ViewConfig[]
  statusFilter?: Map<string, 'include' | 'exclude'>
  labelFilterMap?: Map<string, 'include' | 'exclude'>
  labelConfigs?: LabelConfig[]
  /** Id of the project behind a `project` filter (the route carries only the slug) */
  projectId?: string
}

export function sessionMatchesCurrentFilter(
  session: SessionMeta,
  currentFilter: SessionFilter | undefined,
  options: FilterMatchOptions = {}
): boolean {
  const { evaluateViews, statusFilter, labelFilterMap, labelConfigs, projectId } = options

  const passesStatusFilter = (): boolean => {
    if (!statusFilter || statusFilter.size === 0) return true
    const sessionState = (session.sessionStatus || 'todo') as string

    let hasIncludes = false
    let matchesInclude = false
    for (const [stateId, mode] of statusFilter) {
      if (mode === 'exclude' && sessionState === stateId) return false
      if (mode === 'include') {
        hasIncludes = true
        if (sessionState === stateId) matchesInclude = true
      }
    }
    return !hasIncludes || matchesInclude
  }

  const passesLabelFilter = (): boolean => {
    if (!labelFilterMap || labelFilterMap.size === 0) return true
    const sessionLabelIds = session.labels?.map(l => parseLabelEntry(l).id) || []

    let hasIncludes = false
    let matchesInclude = false
    for (const [labelId, mode] of labelFilterMap) {
      if (mode === 'exclude' && sessionLabelIds.includes(labelId)) return false
      if (mode === 'include') {
        hasIncludes = true
        if (sessionLabelIds.includes(labelId)) matchesInclude = true
      }
    }
    return !hasIncludes || matchesInclude
  }

  if (!passesStatusFilter() || !passesLabelFilter()) return false

  // Private sessions only ever match inside the Private list
  if (!currentFilter) return !isPrivateSession(session)
  if (!inPrimaryFilter(session, currentFilter.kind)) return false

  switch (currentFilter.kind) {
    case 'allSessions':
    case 'archived':
    case 'automationRuns':
    case 'private':
      return true

    case 'flagged':
      return session.isFlagged === true

    case 'state':
      return (session.sessionStatus || 'todo') === currentFilter.stateId

    case 'label': {
      // Shared predicate (descendant-aware + optional project scope) — keep in
      // sync with AppShell's filtered set by construction, not by copy.
      return matchesLabelFilter(session, currentFilter, labelConfigs ?? [])
    }

    case 'project':
      return !!projectId && session.projectId === projectId

    case 'view':
      if (!evaluateViews) return true
      const matched = evaluateViews(session)
      if (currentFilter.viewId === '__all__') return matched.length > 0
      return matched.some(v => v.id === currentFilter.viewId)

    default:
      const _exhaustive: never = currentFilter
      return true
  }
}

// ---------------------------------------------------------------------------
// Private sessions in search (#13)
// ---------------------------------------------------------------------------

/**
 * Private sessions are searchable only from the workspace's Private list while it is unlocked in
 * this window. Everywhere else they are left out of the results (main and "other") and the server
 * is asked not to scan them.
 */
export function canSearchPrivate(
  currentFilter: SessionFilter | undefined,
  workspaceId: string | undefined,
  privateUnlocked: ReadonlySet<string>,
): boolean {
  return currentFilter?.kind === 'private' && isPrivateUnlockedFor(privateUnlocked, workspaceId)
}

type SearchContentApi = Pick<typeof window.electronAPI, 'searchSessionContent'>

/**
 * Full-text search through the server. `includePrivate` is sent only from the unlocked Private
 * list (the server also checks this connection's unlock); outside it, private sessions are
 * dropped from the answer here as well, in case a server doesn't honour the option.
 */
export async function fetchContentSearchResults(
  api: SearchContentApi,
  workspaceId: string,
  query: string,
  searchId: string,
  includePrivate: boolean,
  isPrivateId: (sessionId: string) => boolean,
): Promise<Map<string, ContentSearchResult>> {
  const results: SessionSearchResult[] = await api.searchSessionContent(workspaceId, query, searchId, { includePrivate })
  const resultMap = new Map<string, ContentSearchResult>()
  for (const result of results) {
    if (!includePrivate && isPrivateId(result.sessionId)) continue
    resultMap.set(result.sessionId, {
      matchCount: result.matchCount,
      snippet: result.matches[0]?.snippet || '',
    })
  }
  return resultMap
}

export interface GroupSearchResultsOptions extends FilterMatchOptions {
  currentFilter?: SessionFilter
  isSearchMode: boolean
  /** From `canSearchPrivate`: false leaves private sessions out of both groups */
  includePrivate: boolean
}

export interface GroupedSearchResults {
  matchingFilterItems: SessionMeta[]
  otherResultItems: SessionMeta[]
  exceededSearchLimit: boolean
}

export function hasActiveSearchFilters(
  currentFilter: SessionFilter | undefined,
  statusFilter?: Map<string, FilterMode>,
  labelFilterMap?: Map<string, FilterMode>,
): boolean {
  return (!!currentFilter && currentFilter.kind !== 'allSessions') ||
    (!!statusFilter && statusFilter.size > 0) ||
    (!!labelFilterMap && labelFilterMap.size > 0)
}

/**
 * Split the (already searched and sorted) items into "in the current view" and "other results".
 * Without active filters everything is in the first group. Either way private sessions are left
 * out unless `includePrivate`.
 */
export function groupSearchResults(items: SessionMeta[], options: GroupSearchResultsOptions): GroupedSearchResults {
  const { currentFilter, isSearchMode, includePrivate, evaluateViews, statusFilter, labelFilterMap, labelConfigs, projectId } = options
  const visible = includePrivate ? items : items.filter(item => !isPrivateSession(item))
  const exceeded = visible.length > MAX_SEARCH_RESULTS

  if (!isSearchMode || !hasActiveSearchFilters(currentFilter, statusFilter, labelFilterMap)) {
    return { matchingFilterItems: visible.slice(0, MAX_SEARCH_RESULTS), otherResultItems: [], exceededSearchLimit: exceeded }
  }

  const matching: SessionMeta[] = []
  const others: SessionMeta[] = []
  for (const item of visible) {
    if (matching.length + others.length >= MAX_SEARCH_RESULTS) break
    if (sessionMatchesCurrentFilter(item, currentFilter, { evaluateViews, statusFilter, labelFilterMap, labelConfigs, projectId })) {
      matching.push(item)
    } else {
      others.push(item)
    }
  }
  return { matchingFilterItems: matching, otherResultItems: others, exceededSearchLimit: exceeded }
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useSessionSearch({
  items,
  searchActive,
  searchQuery,
  workspaceId,
  currentFilter,
  projectId,
  evaluateViews,
  statusFilter,
  labelFilterMap,
  labelConfigs,
  collapsedGroups,
  collapsedFamilies,
  groupingMode,
  scrollViewportRef,
}: UseSessionSearchOptions): UseSessionSearchResult {

  const [contentSearchResults, setContentSearchResults] = useState<Map<string, ContentSearchResult>>(new Map())
  const [isSearchingContent, setIsSearchingContent] = useState(false)
  const [isSearchUnavailable, setIsSearchUnavailable] = useState(false)
  const [displayLimit, setDisplayLimit] = useState(INITIAL_DISPLAY_LIMIT)
  const searchInputRef = useRef<HTMLInputElement>(null)

  // Private sessions are searched only from the unlocked Private list (#13)
  const privateUnlocked = useAtomValue(privateUnlockedWorkspacesAtom)
  const includePrivate = canSearchPrivate(currentFilter, workspaceId, privateUnlocked)
  const privateIdsRef = useRef<ReadonlySet<string>>(new Set())
  privateIdsRef.current = useMemo(() => new Set(items.filter(isPrivateSession).map(item => item.id)), [items])

  // Search mode is active when search is open AND query has 2+ characters
  const isSearchMode = searchActive && searchQuery.length >= 2
  const highlightQuery = isSearchMode ? searchQuery : undefined

  // --- Content search (ripgrep IPC with debounce + cancellation) ---

  useEffect(() => {
    if (!workspaceId || !isSearchMode) {
      setContentSearchResults(new Map())
      return
    }

    const searchId = Date.now().toString(36)
    searchLog.info('query:change', { searchId, query: searchQuery })

    let cancelled = false
    setIsSearchingContent(true)
    setIsSearchUnavailable(false)

    const timer = setTimeout(async () => {
      try {
        searchLog.info('ipc:call', { searchId })
        const ipcStart = performance.now()

        const resultMap = await fetchContentSearchResults(
          window.electronAPI,
          workspaceId,
          searchQuery,
          searchId,
          includePrivate,
          id => privateIdsRef.current.has(id),
        )

        if (cancelled) return

        searchLog.info('ipc:received', {
          searchId,
          durationMs: Math.round(performance.now() - ipcStart),
          resultCount: resultMap.size,
        })

        setContentSearchResults(resultMap)

        requestAnimationFrame(() => {
          searchLog.info('render:complete', { searchId, sessionsDisplayed: resultMap.size })
        })
      } catch (error) {
        if (cancelled) return
        // Detect search unavailable (ripgrep not found) vs transient errors
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('SearchUnavailableError') || message.includes('ripgrep')) {
          console.warn('[useSessionSearch] Search unavailable:', message)
          setIsSearchUnavailable(true)
        } else {
          console.error('[useSessionSearch] Content search error:', error)
        }
        setContentSearchResults(new Map())
      } finally {
        if (!cancelled) {
          setIsSearchingContent(false)
        }
      }
    }, 100)

    return () => {
      cancelled = true
      clearTimeout(timer)
      setIsSearchingContent(false)
    }
  }, [workspaceId, isSearchMode, searchQuery, includePrivate])

  // --- Focus search input when search activates ---

  useEffect(() => {
    if (searchActive) {
      searchInputRef.current?.focus()
    }
  }, [searchActive])

  // --- Data pipeline ---

  // Filter out hidden sessions before any processing
  const visibleItems = useMemo(() => items.filter(item => !item.hidden), [items])

  // Sort by most recent activity first
  const sortedItems = useMemo(() =>
    [...visibleItems].sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0)),
    [visibleItems]
  )

  // Filter items by search query or current filter
  const searchFilteredItems = useMemo(() => {
    if (!isSearchMode) {
      return sortedItems.filter(item =>
        sessionMatchesCurrentFilter(item, currentFilter, { evaluateViews, statusFilter, labelFilterMap, labelConfigs, projectId })
      )
    }

    return sortedItems
      .filter(item => contentSearchResults.has(item.id) && (includePrivate || !isPrivateSession(item)))
      .sort((a, b) => {
        const aScore = fuzzyScore(getSessionTitle(a), searchQuery)
        const bScore = fuzzyScore(getSessionTitle(b), searchQuery)

        if (aScore > 0 && bScore === 0) return -1
        if (aScore === 0 && bScore > 0) return 1
        if (aScore !== bScore) return bScore - aScore

        const countA = contentSearchResults.get(a.id)?.matchCount || 0
        const countB = contentSearchResults.get(b.id)?.matchCount || 0
        return countB - countA
      })
  }, [sortedItems, isSearchMode, searchQuery, contentSearchResults, includePrivate, currentFilter, projectId, evaluateViews, statusFilter, labelFilterMap, labelConfigs])

  // Split search results: matching current filter vs others (never private ones outside the
  // unlocked Private list, whether or not a filter is active)
  const { matchingFilterItems, otherResultItems, exceededSearchLimit } = useMemo(() => {
    const grouped = groupSearchResults(searchFilteredItems, {
      currentFilter, isSearchMode, includePrivate, evaluateViews, statusFilter, labelFilterMap, labelConfigs, projectId,
    })

    if (isSearchMode && searchQuery.trim() && searchFilteredItems.length > 0) {
      searchLog.info('search:grouping:result', {
        searchQuery,
        currentFilterKind: currentFilter?.kind,
        hasActiveFilters: hasActiveSearchFilters(currentFilter, statusFilter, labelFilterMap),
        itemCount: searchFilteredItems.length,
        matchingCount: grouped.matchingFilterItems.length,
        othersCount: grouped.otherResultItems.length,
        exceeded: grouped.exceededSearchLimit,
      })
    }

    return grouped
  }, [searchFilteredItems, currentFilter, projectId, evaluateViews, isSearchMode, includePrivate, statusFilter, labelFilterMap, labelConfigs, searchQuery])

  // --- Pagination ---

  useEffect(() => {
    setDisplayLimit(INITIAL_DISPLAY_LIMIT)
  }, [searchQuery])

  // Outside search a sub-session sits under its parent, and the family is placed, grouped and
  // paginated as a whole by its view. Search results stay flat.
  const families = useMemo(
    () => isSearchMode ? [] : buildSessionFamilies(searchFilteredItems),
    [isSearchMode, searchFilteredItems]
  )

  // Collapse-aware pagination: collapsed items are excluded entirely from
  // rows (and therefore keyboard nav). Their counts are returned as
  // collapsedGroupsMeta so the renderer can show header-only groups.
  const { rows, hasMore, collapsedGroupsMeta } = useMemo((): FamilyPage => {
    if (isSearchMode) {
      const { hasMore, collapsedGroupsMeta } = computeCollapsedPagination(searchFilteredItems, displayLimit, collapsedGroups, groupingMode)
      return { rows: [...matchingFilterItems, ...otherResultItems].map(flatRow), hasMore, collapsedGroupsMeta }
    }
    return paginateFamilies(families, displayLimit, collapsedGroups, groupingMode, collapsedFamilies ?? NO_COLLAPSED_FAMILIES)
  }, [isSearchMode, searchFilteredItems, matchingFilterItems, otherResultItems, families, displayLimit, collapsedGroups, groupingMode, collapsedFamilies])

  const loadMore = useCallback(() => {
    setDisplayLimit(prev => Math.min(prev + BATCH_SIZE, searchFilteredItems.length))
  }, [searchFilteredItems.length])

  // Scroll-based pagination: listen for scroll on the actual ScrollArea viewport
  // (IntersectionObserver with root=null doesn't detect scroll inside Radix ScrollArea)
  useEffect(() => {
    if (!hasMore) return
    const viewport = scrollViewportRef?.current
    if (!viewport) return

    const check = () => {
      const { scrollTop, scrollHeight, clientHeight } = viewport
      if (scrollHeight - scrollTop - clientHeight < 200) {
        loadMore()
      }
    }

    check() // fill viewport on mount / after group expand / after a family collapses
    viewport.addEventListener('scroll', check, { passive: true })
    return () => viewport.removeEventListener('scroll', check)
  }, [hasMore, loadMore, displayLimit, collapsedFamilies, scrollViewportRef])

  return {
    isSearchMode,
    highlightQuery,
    isSearchingContent,
    isSearchUnavailable,
    contentSearchResults,
    matchingFilterItems,
    otherResultItems,
    exceededSearchLimit,
    rows,
    families,
    hasMore,
    collapsedGroupsMeta,
    searchInputRef,
  }
}
