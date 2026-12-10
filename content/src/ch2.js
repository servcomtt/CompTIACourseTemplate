'use strict';
// SAMPLE Chapter 2 — Security Fundamentals (objectives 2.1, 2.2).
module.exports = {
  topics: [
    {
      title: 'The CIA Triad',
      paragraphs: [
        `Security controls protect three properties, called the <strong>CIA triad</strong>:`,
        `<ul><li><strong>Confidentiality</strong>: only authorized people can read the data (encryption, access control).</li><li><strong>Integrity</strong>: the data has not been changed without permission (hashing, signatures).</li><li><strong>Availability</strong>: the data and systems are there when needed (backups, redundancy).</li></ul>`,
        `<strong>Least privilege</strong> means giving each account only the access its job needs. <strong>Defense in depth</strong> means layering several controls so one failure does not expose everything.`,
      ],
      keypoint: 'Name the property under threat first; it points to the right control.',
    },
    {
      title: 'Authentication and Encryption',
      paragraphs: [
        `<strong>Authentication</strong> proves who you are with one or more factors: something you know (a password), something you have (a phone or token) and something you are (a fingerprint). <strong>MFA</strong> (multifactor authentication) uses factors from at least two different categories.`,
        `<strong>Encryption</strong> makes data unreadable without a key, protecting confidentiality at rest (on disk) and in transit (on the network). A <strong>hash</strong> is a fixed-length fingerprint of data: it cannot be reversed and is used to check integrity.`,
      ],
      keypoint: 'Two passwords are still one factor. MFA needs two different categories.',
    },
  ],
  scenarios: [
    ['An attacker floods a web server so customers cannot reach it. Which part of the CIA triad is affected?', 'Availability. The data is not exposed or changed, but users cannot reach it.'],
    ['A login asks for a password and then a code from an authenticator app. Is this MFA?', 'Yes: something you know plus something you have.'],
  ],
  labs: [
    {
      type: 'click-match',
      id: 'ch2-lab-cia',
      title: '🎯 Match the Control to the CIA Property',
      instructions: 'Click a card to select it, then click the property it protects.',
      categories: ['Confidentiality', 'Integrity', 'Availability'],
      items: [
        { text: 'Full disk encryption', category: 'Confidentiality' },
        { text: 'File hash comparison', category: 'Integrity' },
        { text: 'Daily offsite backups', category: 'Availability' },
      ],
    },
    {
      type: 'fill-blank',
      id: 'ch2-lab-fill',
      title: '✏️ Security Terms Fill-In',
      instructions: 'Type the correct term for each definition.',
      questions: [
        { prompt: 'Giving an account only the access its job needs is the principle of least _____.', answer: 'privilege' },
        { prompt: 'A one-way, fixed-length fingerprint of data is called a _____.', answer: 'hash' },
      ],
    },
  ],
  flashcards: [
    { term: 'Confidentiality', def: 'Only authorized people can read the data.' },
    { term: 'Integrity', def: 'Data has not been changed without authorization.' },
    { term: 'MFA', def: 'Multifactor authentication: factors from at least two different categories.' },
    { term: 'Hash', def: 'A one-way, fixed-length fingerprint of data used to check integrity.' },
  ],
  quiz: [
    { q: 'Which control mainly protects integrity?', opts: ['Load balancer', 'Hash comparison', 'Screen privacy filter', 'Backup generator'], ans: 1, topicIdx: 0, exp: 'Comparing hashes shows whether data changed, which is integrity.' },
    { q: 'A password plus a PIN is an example of what?', opts: ['Single-factor authentication', 'Two-factor authentication', 'Biometric authentication', 'Federation'], ans: 0, topicIdx: 1, exp: 'Both are something you know, so it is still one factor.' },
  ],
  practice: [
    {
      q: 'A company must make sure that stolen laptops do not expose customer files. Which control best meets this requirement?',
      o: ['Full disk encryption', 'A host-based firewall', 'Automatic OS updates', 'Daily backups'],
      a: 'A',
      e: 'Full disk encryption keeps the data unreadable without the key, so a stolen laptop does not expose files (confidentiality at rest).',
      w: { B: 'A host firewall filters network traffic; it does not protect the disk of a stolen device.', C: 'Updates fix vulnerabilities but do not protect data on a stolen disk.', D: 'Backups restore data (availability) but do not stop a thief from reading it.' },
    },
    {
      q: 'An administrator wants to confirm that a downloaded installer was not modified. What should the administrator compare?',
      o: ['The file size', 'The file hash with the vendor\'s published hash', 'The download speed', 'The file name'],
      a: 'B',
      e: 'Matching the hash with the vendor\'s published value shows that the file content is unchanged (integrity).',
      w: { A: 'Two different files can have the same size.', C: 'Download speed says nothing about the content.', D: 'A file name is easy to fake.' },
    },
    {
      q: 'A help desk technician has full domain administrator rights but only needs to reset user passwords. Which principle does this violate?',
      o: ['Defense in depth', 'Separation of duties', 'Availability', 'Least privilege'],
      a: 'D',
      e: 'Least privilege means giving an account only the access its job needs; password resets do not need domain administrator rights.',
      w: { A: 'Defense in depth is about layering controls, not about the size of one account\'s rights.', B: 'Separation of duties splits a sensitive task between people; here one person simply has too much access.', C: 'Availability is a CIA property, not an access-control principle.' },
    },
    {
      q: 'Which of the following combinations is multifactor authentication?',
      o: ['A password and a security question', 'A fingerprint and a face scan', 'A password and a code from a hardware token', 'A PIN and a password'],
      a: 'C',
      e: 'A password is something you know and a hardware token is something you have: two different categories.',
      w: { A: 'Both are something you know.', B: 'Both are something you are.', D: 'Both are something you know.' },
    },
  ],
};
