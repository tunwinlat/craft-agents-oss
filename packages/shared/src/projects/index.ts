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

export {
  validateProjectPatch,
  validateOrchestrationSettings,
  isProjectMode,
  clampOrchestrationValue,
  ProjectPatchError,
  PROJECT_MODES,
  ORCHESTRATION_COMPACT_WINDOW_RANGE,
  ORCHESTRATION_REPORT_MAX_CHARS_RANGE,
} from './validation.ts';
export type { ProjectPatch } from './validation.ts';

export {
  validateProjectWorkingDirectory,
  createValidatedWorkingDirectory,
  expandWorkingDirectoryInput,
  WorkingDirectoryError,
  MAX_CREATED_LEVELS,
} from './working-directory.ts';
export type { WorkingDirectoryContext, ValidatedWorkingDirectory } from './working-directory.ts';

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
