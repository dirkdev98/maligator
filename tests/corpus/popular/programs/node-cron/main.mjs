import assert from 'node:assert/strict';
import { createTask, getTask, validate } from 'node-cron';

const cadence = '0 0 29 2 *';
assert.equal(validate(cadence), true);
assert.equal(validate('0 98 * * *'), false);
console.log('calendar schedule: valid');
console.log('out-of-range hour: rejected');

const events = [];
let inventoryAvailable = true;
const task = createTask(cadence, () => {
  if (!inventoryAvailable) throw new Error('inventory offline');
  return ['orchard', 'market'];
}, {
  name: 'catalog-rollup',
  timezone: 'UTC',
  logger: { info() {}, warn() {}, error() {}, debug() {} },
});
task.on('task:started', () => events.push('started'));
task.on('task:stopped', () => events.push('stopped'));
task.on('execution:finished', () => events.push('finished'));
task.on('execution:failed', () => events.push('failed'));
try {
  assert.equal(getTask(task.id), task);
  assert.equal(task.getStatus(), 'stopped');
  console.log('registered task: stopped');
  task.start();
  assert.equal(task.getStatus(), 'idle');
  assert.ok(task.getNextRun() instanceof Date);
  console.log('active task: next run available');
  task.stop();
  assert.equal(task.getNextRun(), null);
  console.log('paused task: no next run');

  const result = await task.execute();
  assert.deepEqual(result, ['orchard', 'market']);
  console.log('manual catalog rollup:', result.join(', '));

  inventoryAvailable = false;
  await assert.rejects(task.execute(), /inventory offline/);
  console.log('failed rollup: inventory offline');
  assert.deepEqual(events, ['started', 'stopped', 'finished', 'failed']);
  for (const event of events) console.log('scheduler event:', event);
} finally {
  task.destroy();
}

assert.equal(getTask(task.id), undefined);
console.log('destroyed task: removed from scheduler');
