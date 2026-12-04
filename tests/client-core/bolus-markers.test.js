'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const markers = require('../../lib/client/bolus-markers');

describe('bolus badges', function () {
  it('separates nearby badges and keeps them inside the plot', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      treatment: { id: i }, x: 10 + i, y: 100, label: '0.5'
    }));
    const original = JSON.stringify(items);
    const result = Array.from(markers.layout(items, 400, 400).values());
    assert.ok(result.length >= 8 && result.length <= items.length);
    result.forEach((a, i) => {
      assert.ok(a.x - a.width / 2 >= 0 && a.x + a.width / 2 <= 400);
      assert.ok(a.y - a.height / 2 >= 0 && a.y + a.height / 2 <= 400);
      items.forEach(anchor => {
        assert.ok(Math.hypot(
          Math.max(0, Math.abs(a.x - anchor.x) - a.width / 2),
          Math.max(0, Math.abs(a.y - anchor.y) - a.height / 2)) >= 12);
      });
      result.slice(i + 1).forEach(b => {
        assert.ok(Math.abs(a.x - b.x) >= (a.width + b.width) / 2 + 8 ||
          Math.abs(a.y - b.y) >= (a.height + b.height) / 2 + 8);
      });
    });
    assert.equal(JSON.stringify(items), original);
  });

  it('reserves room for existing carb markers and labels', () => {
    const obstacle = { x: 100, y: 60, radius: 25 };
    const result = Array.from(markers.layout([
      { treatment: {}, x: 100, y: 100, label: '2' }
    ], 400, 400, [obstacle]).values())[0];
    assert.ok(Math.hypot(
      Math.max(0, Math.abs(result.x - obstacle.x) - result.width / 2),
      Math.max(0, Math.abs(result.y - obstacle.y) - result.height / 2)) >=
      obstacle.radius + 8);
  });

  it('rejects connector crossings in a narrow crowded plot', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      treatment: { i }, x: 187.2 + i * 2, y: 42 + i * 5, label: '.5'
    }));
    const positions = markers.layout(items, 390, 140);
    assert.equal(positions.size, items.length);
    markers.drawConnectors(client.chart.focus, positions, [], 390, 140);
    const lines = nodes('.bolus-connector').map(node => ({
      x: +node.getAttribute('x1'), y: +node.getAttribute('y1'),
      dx: +node.getAttribute('x2') - +node.getAttribute('x1'),
      dy: +node.getAttribute('y2') - +node.getAttribute('y1')
    }));
    lines.forEach((a, i) => lines.slice(i + 1).forEach(b => {
      const determinant = a.dx * b.dy - a.dy * b.dx;
      if (!determinant) return;
      const x = b.x - a.x, y = b.y - a.y;
      const t = (x * b.dy - y * b.dx) / determinant;
      const u = (x * a.dy - y * a.dx) / determinant;
      assert.ok(!(t >= 0 && t <= 1 && u >= 0 && u <= 1),
        'connector segments intersected');
    }));
  });

  it('keeps separate badges for treatments sharing a timestamp anchor', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      treatment: { i }, x: 190, y: 70, label: '0.5'
    }));
    assert.equal(markers.layout(items, 390, 140).size, items.length);
  });

  it('falls back to ordinary markers when no badge fits', () => {
    assert.equal(markers.layout([
      { treatment: {}, x: 5, y: 5, label: '1' }
    ], 10, 10).size, 0);
  });

  let env, state, client;
  beforeEach(function () {
    env = createSecureDOM('<!doctype html><html><body></body></html>');
    state = installDomGlobals(env);
    client = makeChart(d3, env.window);
    client.settings.extendedSettings = { bolus: {} };
    client.sbx.data = { profile: { getCarbRatio: () => 10 } };
    client.ddata.treatments = [
      { mills: client.now - 60000, mgdl: 120, insulin: 0.5 },
      { mills: client.now - 120000, mgdl: 120, insulin: 2, carbs: 20 }
    ];
  });
  afterEach(function () { restoreDomGlobals(state); });
  const nodes = selector => Array.from(env.document.querySelectorAll(selector));
  const center = node => ({
    x: +node.getAttribute('x') + +node.getAttribute('width') / 2,
    y: +node.getAttribute('y') + +node.getAttribute('height') / 2
  });

  it('keeps original anchors, dose text, carb labels and tooltips', () => {
    client.renderer.drawTreatments(client);
    assert.equal(nodes('.bolus-badge').length, 2);
    assert.deepEqual(nodes('.bolus-dose').map(n => n.textContent),
      ['0.5', '2']);
    assert.ok(nodes('.draggable-treatment text')
      .some(n => n.textContent === '20 g'));
    const badge = nodes('.bolus-marker')[0];
    const anchor = client.ddata.treatments[0];
    assert.equal(badge.getAttribute('transform'),
      'translate(' + client.chart.xScale(anchor.mills) + ', ' +
      client.chart.yScale(anchor.mgdl) + ')');
    assert.ok(nodes('.bolus-connector')
      .some(n => +n.getAttribute('x1') === client.chart.xScale(anchor.mills)));
    badge.dispatchEvent(new env.window.MouseEvent('mouseover', {
      bubbles: true, clientX: 50, clientY: 50
    }));
    assert.ok(client.tooltip.html().includes('Insulin'));
    client.renderer.drawTreatments(client);
    assert.equal(nodes('.bolus-marker').length, 2);
    assert.equal(nodes('#bolus-halo').length, 1);
  });

  it('keeps the halo hollow and the connector outside the number', () => {
    client.renderer.drawTreatments(client);
    assert.equal(nodes('#bolus-halo feGaussianBlur')[0]
      .getAttribute('stdDeviation'), '2');
    const group = nodes('.bolus-marker')[0];
    const badge = group.querySelector('.bolus-badge');
    const connector = nodes('.bolus-connector')[1];
    const datum = d3.select(group).datum();
    const x = datum.x + center(badge).x;
    const y = datum.y + center(badge).y;
    const endX = +connector.getAttribute('x2');
    const endY = +connector.getAttribute('y2');
    assert.ok(Math.abs(Math.abs(x - endX) -
      +badge.getAttribute('width') / 2) < 0.001 ||
      Math.abs(Math.abs(y - endY) - +badge.getAttribute('height') / 2) < 0.001);
  });

  it('masks every badge and carb label from all connector lines', () => {
    client.renderer.drawTreatments(client);
    const mask = nodes('#bolus-connector-mask')[0];
    assert.equal(nodes('.bolus-connectors')[0].getAttribute('mask'),
      'url(#bolus-connector-mask)');
    assert.equal(nodes('.bolus-connectors')[0].style.pointerEvents, 'none');
    const cutouts = Array.from(mask.querySelectorAll('.badge-cutout'));
    nodes('.bolus-badge').forEach(badge => {
      const datum = d3.select(badge.parentNode).datum();
      const x = datum.x + center(badge).x;
      const y = datum.y + center(badge).y;
      assert.ok(cutouts.some(c =>
        +c.getAttribute('x') + +c.getAttribute('width') / 2 === x &&
        +c.getAttribute('y') + +c.getAttribute('height') / 2 === y &&
        +c.getAttribute('width') > +badge.getAttribute('width')));
    });
    assert.equal(cutouts.length, nodes('.bolus-badge').length);
    assert.ok(mask.querySelectorAll('circle').length > 0);
    assert.equal(+mask.getAttribute('width'), client.chart.xScale.range()[1]);
    client.ddata.treatments = [];
    client.renderer.drawTreatments(client);
    assert.equal(nodes('.bolus-connector').length, 0);
    assert.equal(nodes('#bolus-connector-mask circle').length, 0);
    assert.equal(nodes('#bolus-connector-mask').length, 1);
  });

  it('starts a displaced badge drag at the original time anchor', () => {
    client.editMode = true;
    env.window.confirm = () => false;
    client.renderer.drawTreatments(client);
    const badge = nodes('.bolus-marker')[0];
    const datum = d3.select(badge).datum();
    const circle = badge.querySelector('.bolus-badge');
    const mouse = (target, type, x, y, buttons) => target.dispatchEvent(
      new env.window.MouseEvent(type, {
        bubbles: true, cancelable: true, view: env.window,
        clientX: x, clientY: y, buttons: buttons || 0
      }));
    const x = datum.x + center(circle).x;
    const y = datum.y + center(circle).y;
    mouse(circle, 'mousedown', x, y, 1);
    mouse(env.window, 'mousemove', x - 20, y, 1);
    assert.equal(+nodes('.arrow')[0].getAttribute('x2'), datum.x - 20);
    mouse(env.window, 'mouseup', x - 20, y);
    assert.equal(nodes('.arrow,.drag-droparea').length, 0);
  });

  it('preserves configured compact dose formats and wider labels', () => {
    client.settings.extendedSettings.bolus = {
      renderOver: 1, renderFormatSmall: 'minimal', renderFormat: 'concise'
    };
    client.ddata.treatments[1].insulin = 12.34;
    client.renderer.drawTreatments(client);
    assert.deepEqual(nodes('.bolus-dose').map(n => n.textContent),
      ['.5', '12.34']);
    assert.ok(+nodes('.bolus-badge')[1].getAttribute('width') > 70);
  });

  it('keeps dose labels clear of forecast points', () => {
    client.renderer.drawTreatments(client);
    const first = nodes('.bolus-badge')[0];
    const datum = d3.select(first.parentNode).datum();
    const x = datum.x + center(first).x, y = datum.y + center(first).y;
    client.chart.getForecastData = () => [{
      mills: +client.chart.xScale.invert(x),
      mgdl: client.chart.yScale.invert(y), type: 'forecast'
    }];
    client.renderer.drawTreatments(client);
    nodes('.bolus-badge').forEach(badge => {
      const d = d3.select(badge.parentNode).datum();
      assert.ok(Math.abs(d.x + center(badge).x - x) >=
        +badge.getAttribute('width') / 2 ||
        Math.abs(d.y + center(badge).y - y) >=
        +badge.getAttribute('height') / 2);
    });
  });

  it('keeps the plot height and glucose domain independent of boluses', () => {
    const height = client.chart.focusHeight;
    const domain = client.chart.yScale.domain();
    client.renderer.drawTreatments(client);
    assert.equal(client.chart.focusHeight, height);
    assert.deepEqual(client.chart.yScale.domain(), domain);
    assert.equal(nodes('.bolus-badge')[0].tagName, 'rect');
    assert.ok(+nodes('.bolus-badge')[0].getAttribute('rx') > 0);
  });

  it('respects hidden small doses without removing carb information', () => {
    client.settings.extendedSettings.bolus = {
      renderOver: 1, renderFormatSmall: 'hidden'
    };
    client.renderer.drawTreatments(client);
    assert.deepEqual(nodes('.bolus-dose').map(n => n.textContent), ['2']);
    assert.ok(nodes('.draggable-treatment text')
      .some(n => n.textContent === '20 g'));
  });
});
