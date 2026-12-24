'use strict';

const { JSDOM } = require('jsdom');
const { jQueryFactory } = require('jquery/factory-slim');

function load(html) {
  // Default JSDOM settings do not execute scripts or load subresources.
  return jQueryFactory(new JSDOM(html).window);
}

module.exports = { load };
