import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { agentNames, assertAgent, loadAdapter, assertSupported, loadModels, resolveModel } from '../plugin/runner/lib/agents.mjs';
import { ADAPTER_EXPORTS } from '../plugin/runner/adapters/interface.mjs';
import { pluginRoot } from './helpers.mjs';

const MODELS = {
  glm: {
    default: 'acc/GLM-5.4',
    models: [
      { id: 'acc/GLM-5.4', aliases: ['glm-5.4'], reasoning_levels: ['low', 'high', 'max'], default_level: 'high', enabled: true },
      { id: 'acc/GLM-5.3-Flash', aliases: ['flash'], reasoning_levels: ['low', 'high'], default_level: 'low', enabled: true },
      { id: 'acc/Old', aliases: [], reasoning_levels: ['high'], default_level: 'high', enabled: false },
      { id: 'plain', aliases: [], reasoning_levels: [], enabled: true },
    ],
  },
  codex: { default: null, models: [] },
};
const code = c => e => e.code === c;

// The test stand-in "fake" is registered only while AGENT_TASK_TEST_ADAPTERS=1 (section 13).
async function withTestAdapters(fn) {
  const before = process.env.AGENT_TASK_TEST_ADAPTERS;
  process.env.AGENT_TASK_TEST_ADAPTERS = '1';
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.AGENT_TASK_TEST_ADAPTERS;
    else process.env.AGENT_TASK_TEST_ADAPTERS = before;
  }
}

test('registry: codex and glm are known; an unknown agent is bad_args', async () => {
  delete process.env.AGENT_TASK_TEST_ADAPTERS;
  assert.deepEqual(agentNames().sort(), ['codex', 'glm']);
  await assert.rejects(loadAdapter('nope'), code('bad_args'));
  await assert.rejects(loadAdapter('__proto__'), code('bad_args'));
});

test('registry: the test stand-in fake is hidden from users, known only with AGENT_TASK_TEST_ADAPTERS=1', async () => {
  delete process.env.AGENT_TASK_TEST_ADAPTERS;
  await assert.rejects(loadAdapter('fake'), code('bad_args'));
  await withTestAdapters(async () => {
    assert.deepEqual(agentNames().sort(), ['codex', 'fake', 'glm']);
    assert.equal(typeof (await loadAdapter('fake')).parseLine, 'function');
  });
});

test('registry: AGENT_TASK_TEST_ADAPTERS comes from the env it is given (ctx.env), not from process.env', async () => {
  delete process.env.AGENT_TASK_TEST_ADAPTERS;
  const env = { AGENT_TASK_TEST_ADAPTERS: '1' };
  assert.deepEqual(agentNames(env).sort(), ['codex', 'fake', 'glm']);
  assert.doesNotThrow(() => assertAgent('fake', env));
  assert.equal(typeof (await loadAdapter('fake', env)).parseLine, 'function');
  assert.throws(() => assertAgent('fake', {}), code('bad_args'));
});

for (const name of ['codex', 'glm', 'fake']) {
  test(`contract: adapters/${name}.mjs exports the module interface (section 13)`, async () => {
    const mod = await withTestAdapters(() => loadAdapter(name));
    for (const [key, type] of Object.entries(ADAPTER_EXPORTS)) assert.equal(typeof mod[key], type, key);
    assert.equal(typeof mod.supports.disallow, 'boolean');
  });
}

test('supports: --disallow is unsupported_option for codex, allowed for glm', async () => {
  assert.throws(() => assertSupported('codex', { supports: { disallow: false } }, { disallow: 'Bash' }), code('unsupported_option'));
  assert.doesNotThrow(() => assertSupported('codex', { supports: { disallow: false } }, {}));
  assert.doesNotThrow(() => assertSupported('glm', { supports: { disallow: true } }, { disallow: 'Bash' }));
  const codex = await loadAdapter('codex');
  assert.throws(() => assertSupported('codex', codex, { disallow: 'Bash' }), code('unsupported_option'));
  const glm = await loadAdapter('glm');
  assert.doesNotThrow(() => assertSupported('glm', glm, { disallow: 'Bash' }));
});

test('models: lookup by id, alias, part after the last slash, case-insensitive', () => {
  assert.equal(resolveModel(MODELS, 'glm', { model: 'ACC/glm-5.4' }).model, 'acc/GLM-5.4');
  assert.equal(resolveModel(MODELS, 'glm', { model: 'FLASH' }).model, 'acc/GLM-5.3-Flash');
  assert.equal(resolveModel(MODELS, 'glm', { model: 'glm-5.3-flash' }).model, 'acc/GLM-5.3-Flash');
});

test('models: without --model the section default; without --effort the default_level', () => {
  assert.deepEqual(resolveModel(MODELS, 'glm', {}), { model: 'acc/GLM-5.4', effort: 'high' });
  assert.deepEqual(resolveModel(MODELS, 'glm', { model: 'flash', effort: 'high' }), { model: 'acc/GLM-5.3-Flash', effort: 'high' });
});

test('check 20: unknown model is unknown_model, disabled is bad_args, wrong effort is bad_args', () => {
  assert.throws(() => resolveModel(MODELS, 'glm', { model: 'gpt-x' }), code('unknown_model'));
  assert.throws(() => resolveModel(MODELS, 'glm', { model: 'acc/Old' }), e => e.code === 'bad_args' && /disabled/.test(e.message));
  assert.throws(() => resolveModel(MODELS, 'glm', { model: 'flash', effort: 'max' }), e => e.code === 'bad_args' && /low, high/.test(e.message));
});

test('models: empty reasoning_levels means no effort; an explicit --effort then is bad_args', () => {
  assert.deepEqual(resolveModel(MODELS, 'glm', { model: 'plain' }), { model: 'plain', effort: null });
  assert.throws(() => resolveModel(MODELS, 'glm', { model: 'plain', effort: 'high' }), code('bad_args'));
});

test('models: a model with reasoning levels needs a default_level from them, else models.json is wrong (internal)', () => {
  const section = model => ({ default: 'm', models: [{ id: 'm', aliases: [], enabled: true, ...model }] });
  assert.throws(() => resolveModel({ glm: section({ reasoning_levels: ['low', 'high'] }) }, 'glm', {}), e => e.code === 'internal' && /default_level/.test(e.message));
  assert.throws(() => resolveModel({ glm: section({ reasoning_levels: ['low', 'high'], default_level: 'max' }) }, 'glm', {}), code('internal'));
  // an explicit --effort does not need the default
  assert.equal(resolveModel({ glm: section({ reasoning_levels: ['low', 'high'] }) }, 'glm', { effort: 'low' }).effort, 'low');
});

test('models: an agent without models or default is unknown_model with a hint', () => {
  assert.throws(() => resolveModel(MODELS, 'codex', {}), e => e.code === 'unknown_model' && /config.models\.json/.test(e.message));
  assert.throws(() => resolveModel({}, 'glm', { model: 'x' }), code('unknown_model'));
  assert.throws(() => resolveModel({ glm: { default: 'missing', models: [] } }, 'glm', {}), code('unknown_model'));
});

test('models: the shipped config/models.json loads and its defaults resolve', () => {
  const models = loadModels(path.join(pluginRoot, 'config', 'models.json'));
  for (const agent of agentNames().filter(a => a !== 'fake')) assert.ok(models[agent], agent);
  assert.equal(resolveModel(models, 'glm', {}).model, 'account:zai-individual-coding-plan/GLM-5.4');
});
