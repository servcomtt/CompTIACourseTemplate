'use strict';
// course.config.js — everything that makes this app ONE course. The engine (server, routes, scripts, tests,
// index.html outside generated regions) is shared by every course and synced from the CourseTemplate folder;
// this file and content/src/ are never overwritten by a sync.
//
// The values below describe the template's SAMPLE course ("Example+"). A real course replaces them.
// After editing, run: node scripts/build-content.js
module.exports = {
  // Template version this course's engine files were last synced from (written by scripts/sync-template.js).
  templateVersion: 'template-v12',

  // Identity
  slug: 'example',                 // lowercase; db course slug, window.SB_COURSE, docker names
  storagePrefix: 'example',        // localStorage key prefix (<prefix>_state, <prefix>_pq_stats, ...). Never change it
                                   // after learners have used the app, or their saved progress is orphaned.
  name: 'Example Certification',   // full name, e.g. 'CompTIA SecurityX'
  shortName: 'Example+',           // short name, e.g. 'SecurityX'
  examCode: 'EX0-001',
  vendor: 'Example Vendor',
  description: 'Sample course that ships with the Study Buddy template: two domains, two chapters and one item of every question type.',

  // Practice exam simulation
  exam: {
    maxQuestions: 30,  // questions in an exam-mode deck
    minutes: 45,       // exam-mode countdown
    passPct: 75,       // practice readiness line for the PASS/NOT YET verdict
  },

  // Code labs (lab type 'code-lab') run Python in the browser with Skulpt from jsDelivr. true adds that origin to the CSP.
  codeLabs: { skulpt: false },

  // Study Buddy AI: the subject area the tutor may discuss besides the exam itself ("related <topicArea>").
  ai: { topicArea: 'IT concepts' },

  // Optional: domain name -> chapter ids. Default: derived from each chapter's `domain` in content/src/meta.js.
  // domainChapters: { 'Domain name': ['ch1', 'ch2'] },

  // Database seed (db/seeds.sql content block)
  seed: {
    courseId: 'c-example-000-000000000001',
    version: 'V1',
    passingScore: 70,
  },

  // Content gates used by tests/content-integrity.test.js. A real course raises these.
  outline: { chapters: 2, domains: 2, objectives: 4 },
  contentMinimums: { topics: 2, scenarios: 2, labs: 2, flashcards: 4, quiz: 2, practiceBank: 9 },

  // Optional allowlists for tests/bank-quality.test.js (question numbers with intentional exceptions).
  // strictProvidedExplanations: true = the provided set (quiz_data_full.js) must explain every wrong option (else a CI warning).
  bankQuality: { strictProvidedExplanations: true, bestAnswer: [], duplicateSentence: [], duplicateOption: [], hyphenSpace: [] },
};
