'use strict';

require('should');
const fs = require('fs');

var levels = require('../lib/levels');

describe('Uploader Battery', function ( ) {
  var data = {devicestatus: [{mills: Date.now(), uploader: {battery: 20}}]};

  it('display uploader battery status', function (done) {
    var ctx = {
      settings: {}
      , language: require('../lib/language')(fs)
    };
    ctx.language.set('en');
    ctx.levels = levels;
    var sandbox = require('../lib/sandbox')(ctx);
    
    var sbx = sandbox.clientInit(ctx, Date.now(), data);

    sbx.offerProperty = function mockedOfferProperty (name, setter) {
      name.should.equal('upbat');
      var result = setter();
      result.display.should.equal('20%');
      result.status.should.equal('urgent');
      result.min.value.should.equal(20);
      result.min.level.should.equal(25);
      done();
    };

    var upbat = require('../lib/plugins/upbat')(ctx);
    upbat.setProperties(sbx);

  });

  it('set a pill to the uploader battery status', function (done) {
    var ctx = {
      settings: {}
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.value.should.equal('20%');
          options.labelClass.should.equal('icon-battery-25');
          options.pillClass.should.equal('urgent');
          done();
        }
      }
      , language: require('../lib/language')(fs)
      , levels: levels
    };
    ctx.language.set('en');

    var sandbox = require('../lib/sandbox')();
    var sbx = sandbox.clientInit(ctx, Date.now(), data);
    var upbat = require('../lib/plugins/upbat')(ctx);
    upbat.setProperties(sbx);
    upbat.updateVisualisation(sbx);

  });

  it('hide the pill if there is no uploader battery status', function (done) {
    var ctx = {
      settings: {}
      , pluginBase: {
        updatePillText: function mockedUpdatePillText (plugin, options) {
          options.hide.should.equal(true);
          done();
        }
      }
      , language: require('../lib/language')(fs)
      , levels: levels
    };
    ctx.language.set('en');

    var sandbox = require('../lib/sandbox')();
    var sbx = sandbox.clientInit(ctx, Date.now(), {});
    var upbat = require('../lib/plugins/upbat')(ctx);
    upbat.setProperties(sbx);
    upbat.updateVisualisation(sbx);
  });

  it('hide the pill if there is uploader battery status is -1', function (done) {
    var ctx = {
      settings: {}
      , pluginBase: {
        updatePillText: function mockedUpdatePillText(plugin, options) {
          options.hide.should.equal(true);
          done();
        }
      }, language: require('../lib/language')(fs)
      , levels: levels
    };
    ctx.language.set('en');

    var sandbox = require('../lib/sandbox')();
    var sbx = sandbox.clientInit(ctx, Date.now(), {devicestatus: [{uploader: {battery: -1}}]});
    var upbat = require('../lib/plugins/upbat')(ctx);
    upbat.setProperties(sbx);
    upbat.updateVisualisation(sbx);
  });

  describe('AAPS phone charge on the web', function () {
    const now = Date.UTC(2026, 0, 1, 12);
    const minute = 60000;
    const phone = 'openaps://Synthetic AAPS';
    const language = require('../lib/language')(fs);
    const ctx = { settings: {}, language, levels, pluginBase: {} };
    const plugin = require('../lib/plugins/upbat')(ctx);

    function status (id, minutesAgo, fields) {
      return {
        _id: id, app: 'AAPS', device: phone, openaps: {},
        mills: now - minutesAgo * minute, ...fields
      };
    }

    function render (devicestatus, time = now) {
      const sbx = require('../lib/sandbox')().clientInit(ctx, time, { devicestatus });
      let pill;
      sbx.pluginBase.updatePillText = (_, options) => { pill = options; };
      plugin.setProperties(sbx);
      plugin.updateVisualisation(sbx);
      return pill;
    }

    it('strikes the last charge after 15 minutes without hiding it', function () {
      const report = status('old', 45, { uploader: { battery: 67 }, isCharging: true });
      const data = require('../lib/data/ddata')();
      data.devicestatus = [
        report,
        status('missing', 0, { uploader: null }),
        status('invalid', 1, { uploader: { battery: -1 } }),
        status('other', 0, { app: 'Libre', device: 'libre', uploader: { battery: 96 } }),
        status('activity', 0, { device: 'aaps-activity://test', uploaderBattery: 90 })
      ];
      const snapshot = data.recentDeviceStatus(now);
      const fresh = render([report], report.mills + 15 * minute - 1);
      fresh.value.should.equal('67%⚡');
      fresh.valueClass.should.equal('');
      render([report], report.mills + 15 * minute).valueClass.should.equal('battery-stale');
      const old = render(snapshot);
      old.value.should.equal('67%');
      old.valueClass.should.equal('battery-stale');
      old.info.should.eql([{
        label: 'Last AAPS battery report',
        value: new Date(report.mills).toLocaleString(language.speechCode)
      }]);
    });

    it('refreshes the time even when the percentage stays the same', function () {
      const old = status('old', 45, { uploader: { battery: 67 } });
      const incoming = status('same', 0, { uploader: { battery: 67 }, isCharging: true });
      const future = status('future', -1, { uploader: { battery: 100 } });
      const pill = render([incoming, future, old]);
      pill.value.should.equal('67%⚡');
      pill.valueClass.should.equal('');
      pill.info[0].value.should.equal(new Date(now).toLocaleString(language.speechCode));
      const partial = status('partial', -0.1, { isCharging: false });
      const retained = render([incoming, partial], partial.mills);
      retained.value.should.equal('67%');
      retained.info.should.eql(pill.info);
    });

    it('waits for the new phone and accepts a reported numeric zero', function () {
      const old = status('old', 2, { uploader: { battery: 95 } });
      const device = 'openaps://Replacement AAPS';
      const replacement = status('replacement', 0, { device });
      render([old, replacement]).should.eql({ label: 'AAPS', value: '—' });
      replacement.uploaderBattery = 0;
      render([old, replacement]).value.should.equal('0%');
      replacement.uploader = { battery: -1 };
      render([old, replacement]).value.should.equal('0%');
      replacement.date = old.mills - minute;
      render([replacement, old]).value.should.equal('95%');
    });
  });

  it('should handle virtAsst requests', function (done) {

    var ctx = {
      settings: {}
      , language: require('../lib/language')(fs)
      , levels: levels
    };
    ctx.language.set('en');

    var sandbox = require('../lib/sandbox')();
    var sbx = sandbox.clientInit(ctx, Date.now(), data);
    var upbat = require('../lib/plugins/upbat')(ctx);
    upbat.setProperties(sbx);

    upbat.virtAsst.intentHandlers.length.should.equal(2);

    upbat.virtAsst.intentHandlers[0].intentHandler(function next(title, response) {
      title.should.equal('Uploader Battery');
      response.should.equal('Your uploader battery is at 20%');
      
      upbat.virtAsst.intentHandlers[1].intentHandler(function next(title, response) {
        title.should.equal('Uploader Battery');
        response.should.equal('Your uploader battery is at 20%');

        done();
      }, [], sbx);
      
    }, [], sbx);

  });

});
