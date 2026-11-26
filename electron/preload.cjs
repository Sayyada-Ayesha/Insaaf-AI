'use strict';

const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('insaafDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  arch: process.arch
}));

