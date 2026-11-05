-- DNI del cliente en chat_messages. Se copia de clientes.dni haciendo match
-- por cliente_id. Se rellena lo existente y un trigger lo completa en cada
-- insert (y si cambia cliente_id). El trigger se llama trg_fill_chat_dni para
-- que corra DESPUÉS de trg_fill_chat_cliente_id (Postgres dispara los BEFORE
-- triggers de una misma tabla en orden alfabético), así ya tiene cliente_id.
-- Aplicar con: npx prisma db execute --file prisma/add-chat-messages-dni.sql
-- (run-sql.mjs parte las funciones $$ por los ';').

ALTER TABLE sayasend.chat_messages ADD COLUMN IF NOT EXISTS dni VARCHAR(20);

UPDATE sayasend.chat_messages cm
SET dni = cl.dni
FROM sayasend.clientes cl
WHERE cm.cliente_id = cl.id
  AND cm.dni IS DISTINCT FROM cl.dni;

CREATE OR REPLACE FUNCTION sayasend.fill_chat_dni()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.cliente_id IS NOT NULL THEN
    SELECT cl.dni INTO NEW.dni
    FROM sayasend.clientes cl
    WHERE cl.id = NEW.cliente_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_fill_chat_dni ON sayasend.chat_messages;
CREATE TRIGGER trg_fill_chat_dni
BEFORE INSERT OR UPDATE OF cliente_id ON sayasend.chat_messages
FOR EACH ROW EXECUTE FUNCTION sayasend.fill_chat_dni();

CREATE INDEX IF NOT EXISTS idx_chat_messages_dni ON sayasend.chat_messages (dni);
