/**
 * `yarn nx g ./tools/nx/generators.json:profile <name> --effort high`
 *
 * Writes packages/benchmark/profiles/<name>.json, a one-model matrix for
 * `nx run benchmark:benchmark -- --models profiles/<name>.json`.
 */
const { join } = require('node:path');
const { generateFiles, formatFiles } = require('@nx/devkit');

module.exports = async function profile(tree, options) {
  const target = `packages/benchmark/profiles/${options.name}.json`;
  if (tree.exists(target)) throw new Error(`${target} already exists`);
  generateFiles(tree, join(__dirname, 'files'), 'packages/benchmark/profiles', {
    ...options,
    maxOutputTokens: options.maxOutputTokens ?? null,
    json: (value) => JSON.stringify(value),
    template: '',
  });
  await formatFiles(tree);
};
