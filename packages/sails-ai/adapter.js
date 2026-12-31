/** Duck-typed adapter contract. No inheritance, dummy methods or provider fallback. */
const operations = ['chat', 'stream', 'transcribe', 'synthesize', 'getJob']
const modelFeatureNames = ['tools', 'structuredOutput']
const own = (object, key) => Object.hasOwn(object, key)
function error(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details })
}
function check(condition, message, code = 'E_INVALID_INPUT') {
  if (!condition) throw error(code, message)
}
function capabilities(adapter) {
  return Object.freeze(Object.fromEntries(operations.map(name => [name, typeof adapter[name] === 'function'])))
}
function validateAdapter(adapter, name) {
  check(adapter && typeof adapter.initialize === 'function',
    `sails-ai: Provider '${name}' must implement initialize(config).`, 'E_INVALID_CONFIG')
  check(operations.some(operation => typeof adapter[operation] === 'function'),
    `sails-ai: Provider '${name}' must implement at least one supported operation.`, 'E_INVALID_CONFIG')
  if (adapter.transcribe || adapter.synthesize) {
    check(typeof adapter.getJob === 'function',
      `sails-ai: Speech provider '${name}' must implement getJob(receipt).`, 'E_INVALID_CONFIG')
  }
}
function validateConfig(config) {
  check(config && typeof config === 'object' && typeof config.provider === 'string' &&
    config.providers && typeof config.providers === 'object' && !Array.isArray(config.providers),
    'sails-ai: Invalid ai configuration.', 'E_INVALID_CONFIG')
  const entries = Object.entries(config.providers)
  check(!entries.length || own(config.providers, config.provider),
    'sails-ai: Default provider is not configured in config/ai.js providers.', 'E_INVALID_CONFIG')
  for (const [name, provider] of entries) {
    check(name && provider && typeof provider === 'object' && typeof provider.adapter === 'string' && provider.adapter.length,
      'sails-ai: Every provider requires an adapter module.', 'E_INVALID_CONFIG')
    check(provider.timeoutMs === undefined || (Number.isInteger(provider.timeoutMs) && provider.timeoutMs >= 1 && provider.timeoutMs <= 120000), 'sails-ai: Invalid provider timeoutMs.', 'E_INVALID_CONFIG')
    const features = provider.modelFeatures
    if (features !== undefined) {
      check(features && typeof features === 'object' && !Array.isArray(features),
        'sails-ai: modelFeatures must map model ids to feature arrays.', 'E_INVALID_CONFIG')
      for (const supported of Object.values(features)) {
        check(Array.isArray(supported) && supported.every(item => modelFeatureNames.includes(item)),
          'sails-ai: Unknown model feature.', 'E_INVALID_CONFIG')
      }
    }
  }
}
function features(adapter, config, model = config.model) {
  const declared = (typeof model === 'string' && config.modelFeatures &&
    own(config.modelFeatures, model)) ? config.modelFeatures[model] : []
  return Object.freeze(Object.fromEntries(modelFeatureNames.map(name =>
    [name, adapter.features?.[name] === true && declared.includes(name)])))
}
module.exports = { validateAdapter, validateConfig, capabilities, features, error, check, own }
