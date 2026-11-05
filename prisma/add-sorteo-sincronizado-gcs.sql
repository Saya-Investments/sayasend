-- Cuándo entró la fila al CSV del sorteo en Cloud Storage (bucket
-- del datalake, proyecto ms-datalake-dev). Va aparte de sincronizado_bq_at para
-- que un fallo en un destino no frene al otro: NULL = pendiente y la próxima
-- corrida reescribe el CSV completo.
ALTER TABLE sayasend.preadmision_sorteo ADD COLUMN IF NOT EXISTS sincronizado_gcs_at timestamptz;
