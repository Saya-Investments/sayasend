-- Campañas que no se muestran en la lista ni en el calendario de sayasend,
-- sin borrarlas (sus contactos, envíos y métricas siguen en la base).
ALTER TABLE sayasend.campaigns ADD COLUMN IF NOT EXISTS oculta boolean NOT NULL DEFAULT false;
