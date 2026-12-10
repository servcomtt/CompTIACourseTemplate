'use strict';
// SAMPLE course outline for the Study Buddy template. A real course replaces this file with its exam objectives:
// domains (id, name, pct weight, colours, objectives), chapters (id, domain, title, desc, tags, hero, objectives),
// examDetails and examTips. Chapter ids must match the chN.js files in this folder.
const O = (num, title, bullets) => ({ num, title, bullets });

const objectives = {
  '1.1': O('1.1', 'Explain how data moves across a network.', [
    'OSI and TCP/IP models: layers, encapsulation',
    'Addressing: IPv4, subnet masks, default gateway, DNS',
  ]),
  '1.2': O('1.2', 'Given a scenario, choose the right network service or port.', [
    'Common services: HTTP/HTTPS, SSH, DNS, DHCP',
    'Well-known ports and transport protocols (TCP, UDP)',
  ]),
  '2.1': O('2.1', 'Summarize core security principles.', [
    'CIA triad: confidentiality, integrity, availability',
    'Least privilege, defense in depth',
  ]),
  '2.2': O('2.2', 'Given a scenario, apply basic security controls.', [
    'Authentication factors and MFA',
    'Encryption at rest and in transit, hashing',
  ]),
};

const domains = [
  { id: '1.0', name: 'Networking Basics', pct: 45, color: '#0092b8', text: '#00728f', bg: 'rgba(0,146,184,0.12)', objectives: ['1.1', '1.2'].map((k) => objectives[k]) },
  { id: '2.0', name: 'Security Basics', pct: 55, color: '#7b2d8e', bg: 'rgba(123,45,142,0.12)', objectives: ['2.1', '2.2'].map((k) => objectives[k]) },
];

const ch = (id, domain, title, desc, tags, hero, objs) => ({ id, domain, title, desc, tags, hero, objectives: objs.map((k) => objectives[k]) });

const chapters = [
  ch('ch1', '1.0', 'How Networks Move Data', 'Network models, IP addressing and the services and ports every technician should know.', ['OSI', 'IPv4', 'DNS', 'Ports'], 'Follow a packet from one computer to another and learn the services that make it work.', ['1.1', '1.2']),
  ch('ch2', '2.0', 'Security Fundamentals', 'The CIA triad, least privilege, authentication factors and encryption basics.', ['CIA', 'MFA', 'Encryption', 'Hashing'], 'Learn the principles behind every security control and apply the most common ones.', ['2.1', '2.2']),
];

const examDetails = [
  'Exam code EX0-001 (sample course shipped with the template)',
  'Maximum of 30 questions: multiple-choice and performance-based',
  '45 minutes',
];
const examTips = [
  'Read the last sentence of the question first: it tells you what is being asked',
  'Flag performance-based questions and return to them if you are short on time',
];

module.exports = { domains, chapters, examDetails, examTips, objectives };
