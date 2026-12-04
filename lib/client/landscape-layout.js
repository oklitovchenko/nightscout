'use strict';

// Position existing plugin nodes without moving or replacing their handlers.
module.exports = function fitLandscape (root) {
  if (!root) return;
  var view = root.ownerDocument.defaultView;
  var pills = Array.from(root.querySelectorAll(
    '.statusPills > .pill, .minorPills > .pill, ' +
    '.majorPills > .pill')).filter(function (pill) {
    return !pill.classList.contains('delta') &&
      !pill.classList.contains('timeago');
  });
  if (view.innerWidth <= view.innerHeight) {
    pills.forEach(function (pill) {
      pill.style.removeProperty('left');
      pill.style.removeProperty('top');
      pill.style.removeProperty('transform');
      pill.style.removeProperty('transform-origin');
    });
    ['--reading-font', '--status-font', '--detail-font',
      '--glucose-detail-font']
      .forEach(function (key) {
      root.style.removeProperty(key);
    });
    return;
  }
  var box = root.getBoundingClientRect();
  var reading = root.querySelector('.bgButton');
  var clock = root.querySelector('#currentTime');
  var digits = root.querySelector('.bgSpan');
  if (!reading || !clock || !digits || !box.width) return;
  root.style.setProperty('--detail-font',
    Math.min(24, box.width * 0.017, box.height * 0.12) + 'px');
  var details = Array.from(root.querySelectorAll('.delta, .timeago'));
  var detailSize = Math.min(36, box.width * 0.026, box.height * 0.18);
  function setDetails () {
    root.style.setProperty('--glucose-detail-font', detailSize + 'px');
  }
  setDetails();
  while (detailSize > 8 && details.reduce(function (sum, pill) {
    return sum + pill.scrollWidth + 6;
  }, 0) > box.width * 0.37 - 8) {
    detailSize -= 1;
    setDetails();
  }
  var height = reading.getBoundingClientRect().height;
  var size = Math.min(box.width * 0.16, height * 1.1, 480);
  function setSize () { root.style.setProperty('--reading-font', size + 'px'); }
  setSize();
  while (size > 12 && (clock.scrollWidth > clock.clientWidth + 1 ||
      digits.getBoundingClientRect().width > reading.clientWidth - 12)) {
    size -= 1;
    setSize();
  }
  var heightForPills = Math.max(0, box.height - 4);
  var width = box.width * 0.26 - 12;
  var visible = pills.filter(function (pill) {
    return view.getComputedStyle(pill).display !== 'none';
  });
  var font = Math.min(30, heightForPills * 0.18), rows, total;
  do {
    root.style.setProperty('--status-font', font + 'px');
    rows = [];
    var row = { items: [], width: 0, height: 0 };
    visible.forEach(function (pill) {
      var w = pill.offsetWidth, h = pill.offsetHeight;
      if (row.items.length && row.width + w + 4 > width) {
        rows.push(row);
        row = { items: [], width: 0, height: 0 };
      }
      row.items.push({ node: pill, width: w, height: h });
      row.width += w + (row.items.length > 1 ? 4 : 0);
      row.height = Math.max(row.height, h);
    });
    if (row.items.length) rows.push(row);
    total = rows.reduce(function (sum, r) { return sum + r.height + 4; }, -4);
    if (total <= heightForPills && rows.every(function (r) {
      return r.width <= width;
    })) break;
    font -= 1;
  } while (font >= 8);
  var widest = rows.reduce(function (max, row) {
    return Math.max(max, row.width);
  }, 1);
  var scale = Math.min(1, width / widest, heightForPills / Math.max(total, 1));
  var y = Math.max(0, (heightForPills - total * scale) / 2);
  rows.forEach(function (r) {
    var x = box.width * 0.37 + 6 + (width - r.width * scale) / 2;
    r.items.forEach(function (item) {
      item.node.style.left = x + 'px';
      item.node.style.top = (y + (r.height - item.height) * scale / 2) + 'px';
      item.node.style.transformOrigin = 'top left';
      item.node.style.transform = 'scale(' + scale + ')';
      x += (item.width + 4) * scale;
    });
    y += (r.height + 4) * scale;
  });
};
