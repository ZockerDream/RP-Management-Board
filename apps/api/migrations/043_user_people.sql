-- Jeder Benutzer hat eine Person und damit eine Personenakte (Wunsch des Auftraggebers vom 2026-11-28).
-- Verknüpft über people.user_id (gab es seit 001, war aber ungenutzt). Bestehende Personen werden über den Namen
-- übernommen, damit nichts doppelt eingetragen werden muss; nur wer keinen Treffer hat, bekommt eine neue Person.
-- Die E-Mail des Kontos wird bewusst nicht übernommen: Sie ist nur im Admin Center sichtbar.

-- Technische Konten (z. B. System-Root) bekommen keine Person; Schalter im User-Management
ALTER TABLE users ADD COLUMN no_person boolean NOT NULL DEFAULT false;
UPDATE users SET no_person = true WHERE lower(btrim(name)) = 'system-root';

-- Höchstens eine Person je Benutzer
CREATE UNIQUE INDEX people_user_id_unique ON people (user_id) WHERE user_id IS NOT NULL;

-- Person zum Benutzer anlegen oder eine gleichnamige, noch freie Person übernehmen. Gibt es mehrere, gewinnt die mit
-- den meisten Personenakten, Einträgen und Fallakten, danach eine aktive.
CREATE FUNCTION ensure_user_person(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  u_name text;
  pid uuid;
BEGIN
  SELECT btrim(name) INTO u_name FROM users WHERE id = p_user AND deleted_at IS NULL AND NOT no_person;
  IF u_name IS NULL OR u_name = '' OR EXISTS (SELECT 1 FROM people WHERE user_id = p_user) THEN
    RETURN;
  END IF;
  SELECT p.id INTO pid FROM people p
   WHERE p.user_id IS NULL AND lower(btrim(p.name)) = lower(u_name)
   ORDER BY (SELECT count(*) FROM person_files f WHERE f.person_id = p.id)
          + (SELECT count(*) FROM person_file_entries e WHERE e.person_id = p.id)
          + (SELECT count(*) FROM case_file_people c WHERE c.person_id = p.id) DESC,
            p.active DESC, p.id
   LIMIT 1;
  IF pid IS NULL THEN
    INSERT INTO people (name, kind, user_id) VALUES (u_name, 'employee', p_user);
  ELSE
    UPDATE people SET user_id = p_user WHERE id = pid;
  END IF;
END
$$;

-- Neuer Benutzer (Registrierung, Einladung, Admin Center, Seed): gleich eine Person
CREATE FUNCTION users_person_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM ensure_user_person(NEW.id);
  RETURN NULL;
END
$$;
CREATE TRIGGER users_person_insert AFTER INSERT ON users
  FOR EACH ROW WHEN (NEW.deleted_at IS NULL AND NOT NEW.no_person) EXECUTE FUNCTION users_person_insert();

-- Umbenennen zieht den Namen der Person nach. Gelöschte Benutzer geben ihre Person frei (die Akte bleibt als normale
-- Person bestehen), wiederhergestellte bekommen wieder eine. Wird ein Konto technisch, gibt es seine Person ebenso frei.
CREATE FUNCTION users_person_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.no_person THEN
    UPDATE people SET user_id = NULL WHERE user_id = NEW.id;
    RETURN NULL;
  END IF;
  IF OLD.name IS DISTINCT FROM NEW.name AND btrim(NEW.name) <> '' THEN
    UPDATE people SET name = btrim(NEW.name) WHERE user_id = NEW.id;
  END IF;
  PERFORM ensure_user_person(NEW.id);
  RETURN NULL;
END
$$;
CREATE TRIGGER users_person_update AFTER UPDATE OF name, deleted_at, no_person ON users
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.no_person IS DISTINCT FROM NEW.no_person)
  EXECUTE FUNCTION users_person_update();

-- Bestand: alle vorhandenen Benutzer, älteste zuerst (bei gleichen Namen bekommt der ältere Benutzer die Person)
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT id FROM users WHERE deleted_at IS NULL AND NOT no_person ORDER BY created_at, id LOOP
    PERFORM ensure_user_person(r.id);
  END LOOP;
END
$$;
