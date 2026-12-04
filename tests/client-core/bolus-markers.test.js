'use strict';

const assert = require('assert');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } =
  require('../fixtures/dom-globals');
const makeChart = require('../fixtures/d3-chart');
const markers = require('../../lib/client/bolus-markers');

describe('bolus badges', function () {
  it('sums colliding captions without losing original event anchors', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      treatment: { id: i }, x: 10 + i, y: 35, label: '0.5', units: 0.5
    }));
    const before = JSON.stringify(items);
    const result = markers.layout(items, 400, 70);
    assert.equal(result.size, items.length);
    const groups = Array.from(new Set(result.values()));
    assert.equal(groups.length, 1);
    assert.equal(groups[0].label, 'Σ5');
    assert.equal(groups[0].anchors.length, items.length);
    assert.equal(JSON.stringify(items), before);
    groups[0].anchors.forEach(anchor => {
      assert.ok(anchor.x >= groups[0].x - groups[0].width / 2);
      assert.ok(anchor.x <= groups[0].x + groups[0].width / 2);
    });
  });

  it('keeps every connector vertical, including coincident events', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      treatment: { i }, x: i < 3 ? 190 : 194, y: 42 + i * 5,
      label: '.5', units: 0.5
    }));
    const positions = markers.layout(items, 390, 140);
    markers.drawConnectors(client.chart.focus, positions, [], 390, 140);
    const lines = nodes('.bolus-connector');
    assert.equal(lines.length, items.length);
    lines.forEach((line, i) => {
      assert.equal(+line.getAttribute('x1'), items[i].x);
      assert.equal(+line.getAttribute('x2'), items[i].x);
      assert.equal(+line.getAttribute('y1'), items[i].y);
    });
  });

  it('recomputes grouping at the current pixel scale', () => {
    const items = [0, 20, 40].map((x, i) => ({
      treatment: { i }, x: x + 100, y: 80, label: '1', units: 1
    }));
    const narrow = new Set(markers.layout(items, 400, 70).values());
    const wide = new Set(markers.layout(items.map(item =>
      ({ ...item, x: item.x * 4 })), 800, 200).values());
    assert.equal(narrow.size, 1);
    assert.equal(wide.size, 3);
  });

  it('uses free vertical space before combining overlapping time columns',
    () => {
      const items = [100, 120, 140].map((x, i) => ({
        treatment: { i }, x, y: 100, label: '1', units: 1
      }));
      const groups = [...new Set(markers.layout(items, 400, 300).values())];
      assert.equal(groups.length, 3);
      groups.forEach((group, i) => groups.slice(i + 1).forEach(other => {
        assert.ok(Math.abs(group.y - other.y) >=
          (group.height + other.height) / 2 + 8);
      }));
      assert.equal(groups.reduce((sum, group) => sum + group.anchors.length,
        0), items.length);
    });

  it('falls back to ordinary markers only when the plot is too small', () => {
    assert.equal(markers.layout([
      { treatment: {}, x: 5, y: 5, label: '1' }
    ], 10, 10).size, 0);
  });

  it('does not merge captions merely because the curve fills their column',
    () => {
      const items = [100, 120, 140].map((x, i) => ({
        treatment: { i }, x, y: 100, label: '1', units: 1
      }));
      const curve = Array.from({ length: 100 }, (_, y) =>
        ({ x: 120, y: y * 3, radius: 12 }));
      const groups = new Set(markers.layout(items, 400, 300, curve).values());
      assert.equal(groups.size, 3);
    });

  it('samples only the visible rendered curve without bridging path gaps',
    () => {
      const path = client.chart.focus.append('path')
        .attr('class', 'sgv-line').node();
      path.getTotalLength = () => 1000;
      path.getPointAtLength = length => ({ x: length - 200, y: 65 });
      const points = markers.curveObstacles(client.chart.focus, 400);
      assert.ok(points.length > 100);
      assert.ok(points.length <= 201);
      assert.ok(points.every(p => p.x >= 0 && p.x <= 400 && p.y === 65));
      const result = markers.layout([
        { treatment: {}, x: 200, y: 100, label: '1', units: 1 }
      ], 400, 300, points);
      const badge = [...result.values()][0];
      assert.ok(Math.abs(badge.y - 65) > badge.height / 2 + 12);
      path.remove();
      assert.deepEqual(markers.curveObstacles(client.chart.focus, 400), []);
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
      { mills: client.now - 3600000, mgdl: 120, insulin: 2, carbs: 20 }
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

  it('renders one exact sum and all anchors without dragging the group', () => {
    client.ddata.treatments = [0.1, 0.2, 0.3].map((insulin, i) => ({
      mills: client.now - (60 + i) * 1000, mgdl: 120, insulin
    }));
    client.editMode = true;
    client.chart.focusHeight = 70;
    client.renderer.drawTreatments(client);
    assert.deepEqual(nodes('.bolus-dose').map(n => n.textContent), ['Σ0.6']);
    assert.equal(nodes('.bolus-anchor').length, 3);
    assert.equal(nodes('.bolus-connector').length, 3);
    const summary = nodes('.bolus-summary')[0];
    const details = summary.querySelector('title').textContent.split('\n');
    assert.equal(details.length, 3);
    summary.querySelector('.bolus-badge').dispatchEvent(
      new env.window.MouseEvent('mousedown', {
        bubbles: true, cancelable: true, view: env.window,
        clientX: 50, clientY: 50, buttons: 1
      }));
    assert.equal(nodes('.arrow,.drag-droparea').length, 0);
    nodes('.bolus-connector').forEach(line => {
      assert.equal(line.getAttribute('x1'), line.getAttribute('x2'));
    });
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

  it('dims the chart only inside individual and grouped badges', () => {
    [client.ddata.treatments, [0.1, 0.2].map((insulin, i) => ({
      mills: client.now - (60 + i) * 1000, mgdl: 120, insulin
    }))].forEach(treatments => {
      client.ddata.treatments = treatments;
      client.renderer.drawTreatments(client);
      const backdrops = nodes('.bolus-backdrop');
      assert.equal(backdrops.length, nodes('.bolus-badge').length);
      backdrops.forEach(backdrop => {
        const badge = backdrop.parentNode.querySelector('.bolus-badge');
        ['x', 'y', 'width', 'height', 'rx'].forEach(attribute =>
          assert.equal(backdrop.getAttribute(attribute),
            badge.getAttribute(attribute)));
        assert.equal(backdrop.getAttribute('fill'), 'black');
        assert.equal(backdrop.getAttribute('fill-opacity'), '0.85');
        assert.equal(backdrop.getAttribute('filter'), null);
        assert.equal(backdrop.parentNode.querySelector('.bolus-dose')
          .getAttribute('filter'), null);
        assert.ok(backdrop.compareDocumentPosition(badge) & 4);
      });
    });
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
