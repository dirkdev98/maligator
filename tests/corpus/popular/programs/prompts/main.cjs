const assert = require('node:assert/strict');
const prompts = require('prompts');

function questions() {
  return [
    { type: 'text', name: 'collection', message: 'Collection title',
      validate: (title) => title.trim().length > 0 || 'A title is required',
      format: (title) => title.trim().toLowerCase() },
    { type: 'select', name: 'layout', message: (_, answers) => 'Layout for ' + answers.collection,
      choices: [{ title: 'Grid', value: 'grid' }, { title: 'List', value: 'list' }] },
    { type: (_, answers) => answers.layout === 'grid' ? 'number' : null,
      name: 'columns', message: 'Grid columns', initial: 3 },
    { type: 'confirm', name: 'published', message: 'Publish collection?', initial: false },
  ];
}

async function setup(overrides, responses) {
  const milestones = [];
  prompts.override(overrides);
  prompts.inject(responses);
  const answers = await prompts(questions(), {
    onSubmit(question) { milestones.push('completed ' + question.name); },
    onCancel(question) { milestones.push('cancelled ' + question.name); return false; },
  });
  return { answers, milestones };
}

async function main() {
  const grid = await setup({ collection: '   ' }, ['  FIELD NOTES ', 'grid', undefined, true]);
  assert.deepEqual(grid.answers, { collection: 'field notes', layout: 'grid', columns: 3, published: true });
  assert.deepEqual(grid.milestones, ['completed collection', 'completed layout',
    'completed columns', 'completed published']);
  console.log('blank title override: prompted for title');
  for (const [field, value] of Object.entries(grid.answers)) console.log(field + ':', value);
  for (const milestone of grid.milestones) console.log('grid setup:', milestone);

  const draft = await setup({ collection: ' Trail Guide ' }, ['list', new Error('operator cancelled')]);
  assert.deepEqual(draft.answers, { collection: 'trail guide', layout: 'list' });
  assert.deepEqual(draft.milestones, ['completed layout', 'cancelled published']);
  console.log('list title:', draft.answers.collection);
  console.log('list layout: skipped column question');
  console.log('cancelled publication: returned draft');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
