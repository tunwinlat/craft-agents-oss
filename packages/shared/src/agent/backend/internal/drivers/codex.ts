import { isNativeCodexRuntimeConfigured } from '../../../native-codex-agent.ts';
import { getNativeCodexConnectionError, type LlmConnection } from '../../../../config/llm-connections.ts';
import type { ProviderDriver, StoredConnectionValidationResult } from '../driver-types.ts';

export function getNativeCodexUnavailableReason(): string | undefined {
  if (!isNativeCodexRuntimeConfigured()) return 'The Codex runtime is not available on this server.';
}

/** Checks local routing readiness only. The Codex runtime verifies sign-in on use. */
export function validateNativeCodexConnection(connection: LlmConnection): StoredConnectionValidationResult {
  const error = getNativeCodexConnectionError(connection) ?? getNativeCodexUnavailableReason();
  return error ? { success: false, error } : { success: true };
}

export const codexDriver: ProviderDriver = {
  provider: 'codex',
  buildRuntime: () => ({}),
};
