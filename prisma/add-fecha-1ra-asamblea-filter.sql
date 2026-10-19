-- Filtro por Fec_1raAsamb (fecha de la primera asamblea) al crear una campaña
-- desde BigQuery. Se guarda igual que los demás filtros de segmentación: un
-- solo valor como texto "YYYY-MM-DD" y varios como arreglo JSON, para que el
-- scheduler pueda reconstruir la consulta el día del envío.
ALTER TABLE sayasend.campaigns ADD COLUMN IF NOT EXISTS fecha_1ra_asamblea_filter TEXT;
