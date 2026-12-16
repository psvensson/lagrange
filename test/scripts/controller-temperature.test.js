import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyThermalReading, criticalAbortReason, desktopPackage, isThermalCooled,
  isThermalCriticalAbort, PUBLISHER, readThermalHeadroom, THERMAL_STATE,
} from '../../scripts/checks/wait-for-thermal-headroom.js';
import {startThermalWatchdog} from '../../scripts/checks/thermal-watchdog.js';

const hardware = {
  cpuInfo: 'model name\t: 13th Gen Intel(R) Core(TM) i5-13600KF',
  driver: 'coretemp', label: 'Package id 0', critical: '100000',
};
function sample(cpuCelsius, extra = {}) {
  return classifyThermalReading({cpuCelsius, cpuLimits: desktopPackage(hardware),
    nvmeCompositeCelsius: 40, nvmeCelsius: 50, ...extra});
}

test('desktop package verification is specific and conservative', () => {
  for (const change of [{cpuInfo: '13th Gen Intel'}, {driver: 'k10temp'},
    {label: 'Core 0'}, {critical: '95000'}, {critical: undefined}]) {
    const cpuLimits = desktopPackage({...hardware, ...change});
    assert.equal(cpuLimits, null);
    assert.equal(sample(75, {cpuLimits}).state, THERMAL_STATE.HOLD);
    assert.ok(isThermalCriticalAbort(sample(85, {cpuLimits})));
  }
  assert.equal(sample(85).state, THERMAL_STATE.OK);
  assert.equal(sample(86).state, THERMAL_STATE.HOLD);
  assert.ok(!isThermalCooled(sample(83)));
  assert.ok(isThermalCooled(sample(82)));
  assert.equal(sample(75, {nvmeCompositeCelsius: 65}).state, THERMAL_STATE.HOLD);
  assert.equal(sample(75, {nvmeCelsius: 76}).state, THERMAL_STATE.HOLD);
  assert.ok(isThermalCriticalAbort(sample(80, {nvmeCompositeCelsius: 72})));
  assert.ok(isThermalCriticalAbort(sample(80, {nvmeCelsius: 82})));
});

test('desktop watchdog holds new work through a boost spike and aborts at 95 C', () => {
  const events = [];
  let reading;
  const watchdog = startThermalWatchdog({env: {}, read: () => reading,
    onHold: () => events.push('hold'), onCool: () => events.push('cool'),
    onAbort: (value) => events.push(criticalAbortReason(value))});
  try {
    for (const temperature of [75, 85, 92, 83, 82, 94, 95]) {
      reading = sample(temperature);
      watchdog.pollOnce();
    }
    assert.deepEqual(events, ['hold', 'cool', 'hold', 'CPU package 95C >= 95C abort']);
  } finally {
    watchdog.stop();
  }
});

test('an inherited publisher identity never opts a library caller into desktop limits', () => {
  const prior = process.env[PUBLISHER];
  try {
    process.env[PUBLISHER] = 'a'.repeat(40);
    assert.equal(readThermalHeadroom({preferSysfs: true}).cpuLimits, undefined);
  } finally {
    if (prior === undefined) delete process.env[PUBLISHER];
    else process.env[PUBLISHER] = prior;
  }
});
