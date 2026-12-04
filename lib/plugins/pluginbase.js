'use strict';

var toTextContent = require('../utils/html').toTextContent;

var TOOLTIP_WIDTH = 275;  //min-width + padding

function renderTooltipInfo (tooltipNode, info) {
  while (tooltipNode.firstChild) {
    tooltipNode.removeChild(tooltipNode.firstChild);
  }

  info.forEach(function appendInfo (item, index) {
    if (index > 0) {
      tooltipNode.appendChild(tooltipNode.ownerDocument.createElement('br'));
    }

    var label = tooltipNode.ownerDocument.createElement('strong');
    label.textContent = toTextContent(item.label);
    tooltipNode.appendChild(label);
    tooltipNode.appendChild(tooltipNode.ownerDocument.createTextNode(' ' + toTextContent(item.value)));
  });
}

function placeTooltip (tooltip, event) {
  const node = tooltip.node();
  const view = node.ownerDocument.defaultView;
  const box = node.getBoundingClientRect();
  const width = box.width || TOOLTIP_WIDTH;
  const left = Math.max(view.pageXOffset, Math.min(event.pageX,
    view.pageXOffset + view.innerWidth - width - 8));
  const below = event.pageY + 15;
  const top = below + box.height <= view.pageYOffset + view.innerHeight - 8 ?
    below : Math.max(view.pageYOffset, event.pageY - box.height - 12);
  tooltip.style('left', left + 'px').style('top', top + 'px');
}

function init (majorPills, minorPills, statusPills, bgStatus, tooltip, storage,
  translate, forecastPills) {

  var pluginBase = { };

  pluginBase.forecastInfos = [];
  pluginBase.forecastPoints = {};

  function findOrCreatePill (plugin) {
    var container = null;

    if (forecastPills && forecastPills.length &&
        (plugin.name === 'iob' || plugin.name === 'cob')) {
      container = forecastPills;
    } else if (plugin.pluginType === 'pill-major') {
      container = majorPills;
    } else if (plugin.pluginType === 'pill-status') {
      container = statusPills;
    } else if (plugin.pluginType === 'bg-status') {
      container = bgStatus;
    } else {
      container = minorPills;
    }

    var pillName = 'span.pill.' + plugin.name;
    var pill = container.find(pillName);

    var classes = 'pill ' + plugin.name;

    if (!pill || pill.length === 0) {
      pill = $('<span class="' + classes + '">');
      var pillLabel = $('<label></label>');
      var pillValue = $('<em></em>');
      if (plugin.pillFlip) {
        pill.append(pillValue);
        pill.append(pillLabel);
      } else {
        pill.append(pillLabel);
        pill.append(pillValue);
      }

      container.append(pill);
    } else {
      //reset in case a pill class was added and needs to be removed
      pill.attr('class', classes);
    }

    return pill;
  }

  pluginBase.updatePillText = function updatePillText (plugin, options) {

    var pill = findOrCreatePill(plugin);

    if (options.hide) {
      pill.addClass('hidden');
    } else {
      pill.removeClass('hidden');
    }

    pill.addClass(options.pillClass);

    if (options.directText) {
      pill.text(toTextContent(options.label));
    } else {
      pill.find('label').attr('class', options.labelClass).text(toTextContent(options.label));
      pill.find('em')
        .attr('class', options.valueClass)
        .toggle(options.value != null)
        .text(toTextContent(options.value))
      ;
    }

    pill.off('.pillTooltip');
    if (options.info && options.info.length) {
      pill.removeAttr('title');
      pill.on('mouseover.pillTooltip', function pillMouseover (event) {
        tooltip.style('display', 'block').style('left', '0px')
          .style('top', '0px');
        renderTooltipInfo(tooltip.node(), options.info);
        placeTooltip(tooltip, event);
      });

      pill.on('mouseout.pillTooltip', function pillMouseout () {
        tooltip.style('display', 'none');
      });
    } else {
      pill.attr('title', toTextContent(translate(plugin.label || plugin.name)));
    }
  };
  pluginBase.addForecastPoints = function addForecastPoints (points, info) {
    points.forEach(function eachPoint (point) {
      point.type = 'forecast';
      point.info = info;
      if (point.mgdl < 13) {
        point.color = 'transparent';
      }
    });

    pluginBase.forecastInfos.push(info);
    pluginBase.forecastPoints[info.type] = points;
  };

  return pluginBase;
}

module.exports = init;
