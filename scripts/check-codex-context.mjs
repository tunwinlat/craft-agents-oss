// Source-level parity check for the OpenAI Codex model catalog override: the worker's resolved model
// and the picker entry must agree on context window and output limits.
import { getModels } from '@earendil-works/pi-ai/compat';
import { getPiModelsForAuthProvider } from '../packages/shared/src/config/models-pi.ts';
import { resolvePiModel } from '../packages/pi-agent-server/src/model-resolution.ts';
import { compactionReserveFor } from '../packages/pi-agent-server/src/session-settings.ts';

const models = getModels('openai-codex');
const picker = getPiModelsForAuthProvider('openai-codex');
for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
  const worker = resolvePiModel({ find: (provider, modelId) => models.find(x => x.id === modelId && x.provider === provider) }, id, 'openai-codex');
  const visible = picker.find(x => x.id === `pi/${id}`);
  const enabled = process.env.CRAFT_CODEX_EXTENDED_CONTEXT === '1';
  if (!worker || !visible || worker.contextWindow !== visible.contextWindow || (enabled && worker.contextWindow < 872000) || worker.maxTokens !== 128000) {
    throw new Error(`Context validation failed for ${id}`);
  }
  console.log(id, {window: worker.contextWindow, output: worker.maxTokens, exampleCompactAt: worker.contextWindow - compactionReserveFor(worker.contextWindow, 16384, undefined)});
}
