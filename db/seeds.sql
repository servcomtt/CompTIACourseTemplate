-- =============================================================
-- Study Buddy — Seed Data
-- Works with both PostgreSQL and SQLite.
-- Run AFTER schema creation.
--
-- Provides:
--   • 1 admin user     (admin@studybuddy.local / password)
--   • 1 demo student   (student@studybuddy.local / password)
--   • 1 course         from course.config.js (content block below is generated)
--   • 1 module per chapter, 1 lab record per lab activity (generated)
--   • 2 enrollments    both demo users enrolled in the course
--   • 2 entitlements   student gets access to all labs
--
-- IMPORTANT: Replace password hashes before production use.
-- Hashes below are bcrypt rounds=10 of "password" (the well-known
-- sample hash; it is NOT "changeme123"). server.js refuses to start in production
-- while these accounts exist.
-- Generate fresh hashes:  node -e "require('bcryptjs').hash('yourpassword',10).then(console.log)"
-- =============================================================


-- =============================================================
-- USERS
-- =============================================================

INSERT INTO users (id, email, display_name, password_hash, role, is_active, settings_json)
VALUES
  (
    'u-admin-0000-0000-000000000001',
    'admin@studybuddy.local',
    'Study Buddy Admin',
    '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi', -- password
    'admin',
    1,
    '{}'
  ),
  (
    'u-demo-0000-0000-000000000002',
    'student@studybuddy.local',
    'Demo Student',
    '$2b$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi', -- password
    'student',
    1,
    '{"fontSize":"15","fontFamily":"system","lineHeight":"1.6","theme":"default","reduceMotion":"0","boldText":"0","underlineLinks":"0"}'
  );


-- =============================================================
-- COURSES
-- =============================================================

-- @@BEGIN content@@
INSERT INTO courses (id, slug, exam_code, title, description, vendor, version, chapter_count, passing_score, is_active)
VALUES (
  'c-example-000-000000000001',
  'example',
  'EX0-001',
  'Example Certification',
  'Sample course that ships with the Study Buddy template: two domains, two chapters and one item of every question type.',
  'Example Vendor',
  'V1',
  2,
  70.00,
  1
);

INSERT INTO modules (id, course_id, slug, title, sort_order, topic_count, flashcard_count, quiz_question_count, is_active)
VALUES
  ('m-ch1-0000-0000-000000000001', 'c-example-000-000000000001', 'ch1', 'How Networks Move Data', 1, 2, 4, 2, 1),
  ('m-ch2-0000-0000-000000000002', 'c-example-000-000000000001', 'ch2', 'Security Fundamentals', 2, 2, 4, 2, 1);

INSERT INTO labs (id, module_id, activity_id, title, lab_type, instructions, max_score, passing_score, sort_order, is_active)
VALUES
  ('l-ch1-01', 'm-ch1-0000-0000-000000000001', 'ch1-lab-ports', 'Match the Service to its Port', 'click-match', 'Click a card to select it, then click the correct port.', 100, 70, 1, 1),
  ('l-ch1-02', 'm-ch1-0000-0000-000000000001', 'ch1-lab-layers', 'Order the TCP/IP Layers', 'click-order', 'Order the layers from the one closest to the user to the one closest to the cable.', 100, 70, 2, 1),
  ('l-ch2-01', 'm-ch2-0000-0000-000000000002', 'ch2-lab-cia', 'Match the Control to the CIA Property', 'click-match', 'Click a card to select it, then click the property it protects.', 100, 70, 1, 1),
  ('l-ch2-02', 'm-ch2-0000-0000-000000000002', 'ch2-lab-fill', 'Security Terms Fill-In', 'fill-blank', 'Type the correct term for each definition.', 100, 70, 2, 1);

INSERT INTO course_enrollments (id, user_id, course_id, enrolled_by, is_active)
VALUES
  ('e-admin-sx-0000000000001', 'u-admin-0000-0000-000000000001', 'c-example-000-000000000001', 'u-admin-0000-0000-000000000001', 1),
  ('e-demo-sx-00000000000001', 'u-demo-0000-0000-000000000002',  'c-example-000-000000000001', 'u-admin-0000-0000-000000000001', 1);

INSERT INTO user_lab_entitlements (id, user_id, lab_id, granted_by)
SELECT 'ent-demo-' || l.id, 'u-demo-0000-0000-000000000002', l.id, 'u-admin-0000-0000-000000000001'
FROM labs l
WHERE l.module_id IN ('m-ch1-0000-0000-000000000001', 'm-ch2-0000-0000-000000000002');
-- @@END content@@
