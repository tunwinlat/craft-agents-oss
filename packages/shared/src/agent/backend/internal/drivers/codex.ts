import { isNativeCodexRuntimeConfigured } from '../../../native-codex-agent.ts';
import { getNativeCodexConnectionError, type LlmConnection } from '../../../../config/llm-connections.ts';
import type { ProviderDriver, StoredConnectionValidationResult } from '../driver-types.ts';

export function getNativeCodexUnavailableReason(): string | undefined {
  if (process.env.CRAFT_NATIVE_CODEX_BETA !== '1') return 'Native Codex beta is disabled on this host.';
  if (!isNativeCodexRuntimeConfigured()) return 'Native Codex runtime is not configured on this host.';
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
