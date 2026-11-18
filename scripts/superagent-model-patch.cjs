'use strict';
// Render the optional TokenHub model overlay with literal values. The settings panel validates the raw profile config,
// where a `!!js` value is still an unevaluated {__jsExpr} object, so string and number fields must not be expressions.
const fs = require('node:fs');

function render(env) {
  const baseURL = env.MODEL_BASE_URL || 'http://10.41.94.143:18080/v1';
  const model = env.MODEL_ID || 'deepseek-v4.1-flash';
  const contextWindow = Number(env.MODEL_CONTEXT_WINDOW || 262144);
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
    throw new Error('MODEL_CONTEXT_WINDOW must be a positive integer');
  }
  const s = JSON.stringify;
  return `- id: llm-pi-ai
  config:
    providers:
      tokenhub:
        displayName: TokenHub
        apiKeyEnv: MODEL_API_KEY
        api: openai-completions
        baseURL: ${s(baseURL)}
        models:
          - id: ${s(model)}
            name: ${s(model)}
            contextWindow: ${contextWindow}
- id: agent-default-model
  config:
    provider: tokenhub
    model: ${s(model)}
`;
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target) throw new Error('usage: superagent-model-patch.cjs <output>');
  const temporary = `${target}.${process.pid}`;
  fs.writeFileSync(temporary, render(process.env), { mode: 0o600 });
  fs.renameSync(temporary, target);
}

module.exports = { render };
