CREATE TABLE voice_profiles (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  project_id integer NOT NULL,
  name text NOT NULL,
  gender text DEFAULT '' NOT NULL,
  age_range text DEFAULT '' NOT NULL,
  timbre text DEFAULT '' NOT NULL,
  accent text DEFAULT '' NOT NULL,
  pace text DEFAULT '' NOT NULL,
  tone_habit text DEFAULT '' NOT NULL,
  signature text DEFAULT '' NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
