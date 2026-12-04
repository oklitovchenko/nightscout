'use strict';

const assert = require('assert');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const fit = require('../../lib/client/landscape-layout');

describe('bounded landscape summary', function () {
  it('fits many plugin labels without moving their DOM nodes', () => {
    const env = createSecureDOM('<div class="primary"><div id="currentTime">' +
      '12:34</div><div class="bgButton"><span class="bgSpan">12.3 →</span>' +
      '</div><div class="statusPills"></div></div>');
    const root = env.document.querySelector('.primary');
    Object.defineProperties(env.window, {
      innerWidth: { value: 1000, configurable: true },
      innerHeight: { value: 700, configurable: true }
    });
    root.getBoundingClientRect = () => ({ width: 1000, height: 180 });
    const reading = root.querySelector('.bgButton');
    reading.getBoundingClientRect = () => ({ height: 150 });
    Object.defineProperty(reading, 'clientWidth', { value: 370 });
    const clock = root.querySelector('#currentTime');
    Object.defineProperty(clock, 'clientWidth', { value: 370 });
    const font = name => parseFloat(root.style.getPropertyValue(name));
    Object.defineProperty(clock, 'scrollWidth', {
      get: () => font('--reading-font') * 2.5
    });
    root.querySelector('.bgSpan').getBoundingClientRect = () => ({
      width: font('--reading-font') * 2.5
    });
    const parent = root.querySelector('.statusPills');
    const pills = Array.from({ length: 14 }, (_, i) => {
      const pill = env.document.createElement('span');
      pill.className = 'pill'; pill.textContent = 'Plugin ' + i;
      parent.appendChild(pill);
      Object.defineProperties(pill, {
        offsetWidth: { get: () => 8 + 9 * font('--status-font') * 0.52,
          configurable: true },
        offsetHeight: { get: () => 8 + font('--status-font') * 1.1 }
      });
      return pill;
    });
    const timeago = env.document.createElement('span');
    timeago.className = 'pill timeago'; parent.appendChild(timeago);
    const delta = env.document.createElement('span');
    delta.className = 'pill delta'; parent.appendChild(delta);
    let detailWidth = 6;
    [delta, timeago].forEach(pill => {
      Object.defineProperty(pill, 'scrollWidth', {
        get: () => detailWidth * font('--glucose-detail-font')
      });
    });
    fit(root);
    assert.ok(font('--glucose-detail-font') > font('--detail-font'));
    assert.ok(delta.scrollWidth + timeago.scrollWidth + 12 <= 370);
    detailWidth = 20;
    fit(root);
    assert.ok(delta.scrollWidth + timeago.scrollWidth + 12 <= 370);
    detailWidth = 6;
    fit(root);
    assert.equal(timeago.style.left, '');
    assert.ok(font('--reading-font') > 120);
    assert.ok(font('--status-font') < 30);
    assert.ok(root.querySelector('.bgSpan')
      .getBoundingClientRect().width < 370);
    pills.forEach(pill => {
      assert.equal(pill.parentNode, parent);
      assert.ok(parseFloat(pill.style.left) >= 370);
      assert.ok(parseFloat(pill.style.left) + pill.offsetWidth <= 630);
      assert.ok(parseFloat(pill.style.top) >= 0);
      assert.ok(parseFloat(pill.style.top) + pill.offsetHeight <= 176);
    });
    // Extremely long labels still stay inside the reserved summary area.
    pills.forEach(pill => Object.defineProperty(pill, 'offsetWidth', {
      get: () => 1500, configurable: true
    }));
    fit(root);
    const scale = parseFloat(pills[0].style.transform.slice(6));
    assert.ok(scale < 1);
    pills.forEach(pill => {
      assert.ok(parseFloat(pill.style.left) >= 370);
      assert.ok(parseFloat(pill.style.left) + pill.offsetWidth * scale <= 630);
      assert.ok(parseFloat(pill.style.top) + pill.offsetHeight * scale <= 176);
    });
    Object.defineProperty(env.window, 'innerWidth', { value: 390 });
    fit(root);
    pills.forEach(pill => assert.equal(pill.style.left, ''));
    assert.equal(root.style.getPropertyValue('--reading-font'), '');
    assert.equal(root.style.getPropertyValue('--glucose-detail-font'), '');
  });
});
