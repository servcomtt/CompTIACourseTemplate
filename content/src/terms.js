'use strict';
// SAMPLE terminology groups (one per domain). Shown on the Terminology page and in search.
module.exports = [
  { id: 'tg1', label: '1.0 Networking Basics', badge: '1.0', color: '#0092b8', bg: 'rgba(0,146,184,0.12)', terms: [
    { name: 'Packet', def: 'A unit of data with an IP header, sent across a network.' },
    { name: 'Port', def: 'A number that identifies which program on a host should receive the data.', subtypes: [
      { name: 'Well-known port', def: 'Ports 0-1023, assigned to common services such as HTTPS (443).' },
    ] },
  ] },
  { id: 'tg2', label: '2.0 Security Basics', badge: '2.0', color: '#7b2d8e', bg: 'rgba(123,45,142,0.12)', terms: [
    { name: 'Least privilege', def: 'Giving each account only the access its job needs.' },
    { name: 'Defense in depth', def: 'Layering several controls so one failure does not expose everything.' },
  ] },
];
