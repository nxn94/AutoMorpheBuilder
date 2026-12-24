'use strict';

const { load } = require('../html');

test('extracts HTML without executing embedded scripts', () => {
  const $ = load('<main><a href="/apk">A &amp; B</a></main><script>document.querySelector("main").remove()</script>');
  expect($('main a').attr('href')).toBe('/apk');
  expect($('main a').text()).toBe('A & B');
});
