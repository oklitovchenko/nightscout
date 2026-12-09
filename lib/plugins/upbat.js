'use strict';

var times = require('../times');
var pick = require('../utils/pick');

function init(ctx) {
  var translate = ctx.language.translate;

  var upbat = {
    name: 'upbat'
    , label: 'Uploader Battery'
    , pluginType: 'pill-status'
    , pillFlip: true
  };

  upbat.getPrefs = function getPrefs(sbx) {
    return {
      warn: sbx.extendedSettings.warn ? sbx.extendedSettings.warn : 30
      , urgent: sbx.extendedSettings.urgent ? sbx.extendedSettings.urgent : 20
      , enableAlerts: sbx.extendedSettings.enableAlerts
    };
  };

  upbat.setProperties = function setProperties (sbx) {
    sbx.offerProperty('upbat', function setUpbat2 ( ) {
      return upbat.analyzeData(sbx);
    });
  };

  function byBattery (status) {
    return status.uploader.battery;
  }

  function batteryLevel (battery) {
    if (battery >= 95) return 100;
    if (battery >= 55) return 75;
    return battery >= 30 ? 50 : 25;
  }

  function batteryNotification (battery, prefs) {
    if (battery <= prefs.warn && battery > prefs.urgent) return ctx.levels.WARN;
    if (battery <= prefs.urgent) return ctx.levels.URGENT;
  }

  function aapsPill (sbx) {
    const reports = [];
    let source;
    for (const status of sbx.data.devicestatus || []) {
      const device = status?.device;
      if (typeof device !== 'string' || !device.startsWith('openaps://') ||
          (status.app !== 'AAPS' && !/^openaps:\/\/androidaps\b/i.test(device))) continue;
      const at = Number.isFinite(status.date) && status.date > 0
        ? status.date : sbx.entryMills(status);
      if (!Number.isFinite(at) || at <= 0 || at > sbx.time) continue;
      const report = { status, at };
      reports.push(report);
      if (!source || at > source.at) source = report;
    }
    if (!source) return null;

    // Resolve the phone before the charge, so an old phone cannot fill the gap.
    let latest;
    for (const { status, at } of reports) {
      if (status.device !== source.status.device || (latest && at <= latest.at)) continue;
      const battery = [status.uploader?.battery, status.uploaderBattery]
        .find(value => Number.isFinite(value) && value >= 0 && value <= 100);
      if (battery !== undefined) {
        latest = { battery, at, charging: status.isCharging === true };
      }
    }
    if (!latest) return { label: 'AAPS', value: '—' };

    const { battery, at, charging } = latest;
    const stale = sbx.time - at >= times.mins(15).msecs;
    return {
      value: battery + '%' + (!stale && at === source.at && charging ? '⚡' : '')
      , valueClass: stale ? 'battery-stale' : ''
      , labelClass: 'icon-battery-' + batteryLevel(battery)
      , pillClass: stale ? '' : ctx.levels.toStatusClass(
        batteryNotification(battery, upbat.getPrefs(sbx)))
      , info: [{
        label: translate('Last AAPS battery report')
        , value: new Date(at).toLocaleString(sbx.language?.speechCode)
      }]
    };
  }

  upbat.analyzeData = function analyzeData (sbx) {

    var prefs = upbat.getPrefs(sbx);
    var recentMins = 30;
    var recentMills = sbx.time - times.mins(recentMins).msecs;

    var recentData = sbx.data.devicestatus?.filter(function eachStatus (status) {
      return status?.uploader && sbx.entryMills(status) <= sbx.time && sbx.entryMills(status) >= recentMills;
    });

    var result = {
      level: undefined
      , display: '?%'
      , status: undefined
      , devices: {}
    };

    function getDevice (status) {
      var uri = status.device || 'uploader';
      var device = result.devices[uri];

      if (!device) {
        device = {
          //TODO: regex to look for any uri schemes, such as: xdrip://phone
          name: uri.indexOf('openaps://') === 0 ? uri.substring('openaps://'.length) : uri
          , uri: uri
          , statuses: [ ]
        };

        result.devices[uri] = device;
      }
      return device;
    }

    function analyzeStatus (status) {

      var uploaderStatus = status.uploader;

      var battery = uploaderStatus.battery;
      var voltage = uploaderStatus.batteryVoltage;
      var charging = status.isCharging ? status.isCharging : false;
      var voltageDisplay;

      if (voltage) {
        if (voltage > 1000) {
          voltage = voltage / 1000;
        }
        voltageDisplay = voltage.toFixed(3) + 'v';
      }

      if (battery || voltage) {
        uploaderStatus.value = battery || voltage;

        if (battery) {
          uploaderStatus.battery = battery;
        }

        if (voltage) {
          uploaderStatus.voltage = voltage;
          uploaderStatus.voltageDisplay = voltageDisplay;
        }

        uploaderStatus.display = (battery ? battery + '%' : voltageDisplay) + (charging ? "⚡" : "");

        uploaderStatus.level = batteryLevel(battery);
        const notification = batteryNotification(battery, prefs);
        if (notification !== undefined) uploaderStatus.notification = notification;

      }
    }
    recentData?.forEach(function eachRecentStatus (status) {
      analyzeStatus(status);
      var device = getDevice(status);
      device.statuses.push(pick(status, ['uploader', 'created_at', 'mills', '_id']));
    });

    var recentLowests = [ ];
    Object.values(result.devices)?.forEach(function eachDevice (device) {
      device.statuses = device.statuses.sort((a, b) => sbx.entryMills(b) - sbx.entryMills(a));
      var first = device.statuses?.[0];
      var recent = sbx.entryMills(first) - times.mins(10).msecs;      var recentLowest = device.statuses
        .filter(function isRecent (status) {
          return sbx.entryMills(status) > recent;
        })
        .reduce((min, current) => {
          if (!min || byBattery(current) < byBattery(min)) {
            return current;
          }
          return min;
        }, null);

      device.min = recentLowest.uploader;
      recentLowests.push(recentLowest);
    });

    var min = recentLowests.reduce((min, current) => {
      if (!min || byBattery(current) < byBattery(min)) {
        return current;
      }
      return min;
    }, null);

    if (min && min.uploader) {
      result.level = min.uploader.level;
      result.display = min.uploader.display;
      result.status = ctx.levels.toStatusClass(min.uploader.notification);
      result.min = min.uploader;
    }

    return result;
  };

  upbat.checkNotifications = function checkNotifications(sbx) {
    var prefs = upbat.getPrefs(sbx);

    var prop = sbx.properties.upbat;
    if (!prop || !prefs.enableAlerts) { return; }
    if (prop.min && prop.min.notification && prop.min.notification >= ctx.levels.WARN) {
      var message = Object.values(prop.devices).map(function toMessage (device) {
        var info = [
          device.name
          , device.min.display
        ];

        if (device.min && device.min.battery && device.min.voltageDisplay) {
          info.push('(' + device.min.voltageDisplay + ')');
        }

        return info.join(' ');
      }).join('; ');

      sbx.notifications.requestNotify({
        level: prop.min.notification
        , title: ctx.levels.toDisplay(prop.min.notification) + ' Uploader Battery is Low'
        , message: message
        , pushoverSound: 'echo'
        , group: 'Uploader Battery'
        , plugin: upbat
        , debug: prop
      });
    }
  };

  upbat.updateVisualisation = function updateVisualisation (sbx) {
    const aaps = aapsPill(sbx);
    if (aaps) return sbx.pluginBase.updatePillText(upbat, aaps);

    var prop = sbx.properties.upbat;

    var infos = null;    if (Object.values(prop.devices).length > 1) {
      infos = Object.values(prop.devices).map(function toInfo (device) {
        var info = {
          label: device.name
          , value: device.min.display
        };

        if (device.min && device.min.battery && device.min.voltageDisplay) {
          info.value += ' (' + device.min.voltageDisplay + ')';
        }

        if (device.min && device.min.temperature) {
          info.value += ' ' + device.min.temperature;
        }
        return info;
      });
    } else {
      if (prop.min && prop.min.battery && prop.min.voltageDisplay) {
        infos = [{label: 'Voltage', value: prop.min.voltageDisplay}];
      }
      if (prop.min && prop.min.temperature) {
        infos.push({label: 'Temp', value : prop.min.temperature});
      }
    }

    sbx.pluginBase.updatePillText(upbat, {
      value: prop && prop.display
      , labelClass: prop && prop.level && 'icon-battery-' + prop.level
      , pillClass: prop && prop.status
      , info: infos
      , hide: !(prop && prop.min && prop.min.value && prop.min.value >= 0)
    });
  };

  function virtAsstUploaderBatteryHandler (next, slots, sbx) {
    var upBat = sbx?.properties?.upbat?.display;
    if (upBat) {
      var response = translate('virtAsstUploaderBattery', {
        params: [
          upBat
        ]
      });
      next(translate('virtAsstTitleUploaderBattery'), response);
    } else {
      next(translate('virtAsstTitleUploaderBattery'), translate('virtAsstUnknown'));
    }
  }

  upbat.virtAsst = {
    intentHandlers: [
      {
        // for backwards compatibility
        intent: 'UploaderBattery'
        , intentHandler: virtAsstUploaderBatteryHandler
      }
      , {
        intent: 'MetricNow'
        , metrics: ['uploader battery']
        , intentHandler: virtAsstUploaderBatteryHandler
      }
    ]
  };

  return upbat;

}

module.exports = init;
