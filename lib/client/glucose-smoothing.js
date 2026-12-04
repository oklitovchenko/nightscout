'use strict';

var HALF_WINDOW = require('../times').mins(3).msecs / 2;

// Input is one chronological, valid segment. Keep live endpoints unchanged.
module.exports = function smoothGlucose (entries) {
  var left = 0, right = 0, sum = 0;
  return entries.map(function (entry, index) {
    while (right < entries.length &&
        entries[right].mills <= entry.mills + HALF_WINDOW) {
      sum += entries[right++].mgdl;
    }
    while (left < right &&
        entries[left].mills < entry.mills - HALF_WINDOW) {
      sum -= entries[left++].mgdl;
    }
    if (index === 0 || index === entries.length - 1) return entry;
    var display = Object.assign({}, entry, { mgdl: sum / (right - left) });
    delete display.scaled;
    delete display.mmol;
    return display;
  });
};
