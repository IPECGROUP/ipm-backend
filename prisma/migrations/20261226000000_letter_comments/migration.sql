CREATE TABLE letter_comments (
  id SERIAL PRIMARY KEY,
  letter_id INTEGER NOT NULL REFERENCES "Letter"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  author_id INTEGER REFERENCES "User"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  parent_id INTEGER REFERENCES letter_comments(id) ON DELETE CASCADE ON UPDATE CASCADE,
  body TEXT NOT NULL,
  mentions JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX letter_comments_letter_id_id_idx ON letter_comments(letter_id, id);
