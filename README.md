# CourseTemplate — Study Buddy engine

Shared code for the CompTIA Study Buddy exam-prep apps, with a small sample course so the engine can be built and
tested on its own. Courses (SecurityX, DataPlus, Security+, Server+, Cloud+, SecAI+) keep their own content and sync
this engine. See [docs/TEMPLATE.md](docs/TEMPLATE.md).

```bash
npm install
node scripts/build-content.js && npm run check:question-sync && npm test
npm run dev   # http://localhost:3001 shows the sample course
```
