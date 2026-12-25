import assert from 'node:assert/strict';
import sinon from 'sinon';

function checkout(service, audit) {
  return async (product) => {
    try {
      const row = await service.reserve(product);
      setTimeout(() => audit.notify(product, row.shelf), 100);
      return 'reserved ' + product;
    } catch (error) {
      audit.record(product, error.message);
      return 'could not reserve ' + product;
    }
  };
}

const service = { reserve: async () => ({ shelf: 'overflow' }) };
const audit = { notify() {}, record() {} };
const sandbox = sinon.createSandbox();
try {
  const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const reserve = sandbox.stub(service, 'reserve');
  reserve.withArgs('map').resolves({ shelf: 'north' });
  reserve.withArgs('atlas').rejects(new Error('out of stock'));
  const notify = sandbox.spy(audit, 'notify');
  const record = sandbox.spy(audit, 'record');
  const reserveProduct = checkout(service, audit);

  const first = await reserveProduct('map');
  assert.equal(first, 'reserved map');
  assert.equal(notify.callCount, 0);
  console.log('checkout:', first);
  console.log('notification before timer: absent');

  clock.tick(99);
  sinon.assert.notCalled(notify);
  console.log('notification before deadline: absent');
  clock.tick(1);
  sinon.assert.calledOnceWithExactly(notify, 'map', 'north');
  console.log('notification product:', notify.firstCall.args[0]);
  console.log('notification shelf:', notify.firstCall.args[1]);

  const refused = await reserveProduct('atlas');
  assert.equal(refused, 'could not reserve atlas');
  sinon.assert.calledOnceWithExactly(record, 'atlas', 'out of stock');
  console.log('checkout:', refused);
  console.log('audit reason:', record.firstCall.args[1]);
  assert.ok(reserve.firstCall.calledBefore(notify.firstCall));
  assert.ok(notify.firstCall.calledBefore(reserve.secondCall));
  assert.ok(reserve.secondCall.calledBefore(record.firstCall));
  console.log('service, notification and failure: ordered');

  clock.runAll();
  sinon.assert.calledOnce(notify);
  console.log('failed order notification: absent');
} finally {
  sandbox.restore();
}
assert.deepEqual(await service.reserve('map'), { shelf: 'overflow' });
console.log('sandbox restore: real service returned');
