/**
 * Projects Module
 *
 * Public exports for project management.
 */

export type {
  ProjectConfig,
  ProjectAsset,
  CreateProjectInput,
  LoadedProject,
  ProjectPromptContext,
  ProjectMode,
  ProjectOrchestrationSettings,
} from './types.ts';

export {
  ORCHESTRATOR_DEFAULT_COMPACT_WINDOW,
  ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS,
  MAPPED_VIEW_TEAM_IDLE_HIDE_MS,
} from './types.ts';

export { isProjectScoped } from './visibility.ts';
export type { ProjectScopedSessionLike } from './visibility.ts';

export {
  // Path utilities
  ensureProjectsDir,
  ensureProjectAssetsDir,
  getWorkspaceProjectsPath,
  getProjectPath,
  isValidProjectSlug,
  getProjectAssetsPath,
  getProjectMemoryPath,
  MEMORY_FILENAME,
  // Config operations
  loadProjectConfig,
  saveProjectConfig,
  // Memory operations
  loadProjectMemory,
  appendProjectMemoryEntry,
  // Load operations
  loadProject,
  loadProjectById,
  loadWorkspaceProjects,
  // Create/update/delete
  generateProjectSlug,
  createProject,
  updateProject,
  deleteProject,
  projectExists,
  // Asset operations
  listProjectAssets,
  uploadProjectAsset,
  deleteProjectAsset,
  sanitizeAssetFilename,
} from './storage.ts';

export type { UploadProjectAssetInput } from './storage.ts';
