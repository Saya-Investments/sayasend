import { NextRequest, NextResponse } from 'next/server'

import { listBigQueryFechas1raAsamblea } from '@/lib/bigquery'

export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const tableName = request.nextUrl.searchParams.get('databaseName')?.trim()

  if (!tableName) {
    return NextResponse.json(
      {
        success: false,
        error: 'databaseName is required',
      },
      { status: 400 },
    )
  }

  try {
    const fechas = await listBigQueryFechas1raAsamblea(tableName)

    return NextResponse.json({
      success: true,
      data: fechas,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'

    return NextResponse.json(
      {
        success: false,
        error: `Failed to load BigQuery fechas de 1ra asamblea: ${message}`,
      },
      { status: 500 },
    )
  }
}
