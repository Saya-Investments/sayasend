import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'

import { AppLayout } from '@/components/layout/app-layout'
import { CampaignDetailView } from '@/components/campaigns/campaign-detail-view'
import { Button } from '@/components/ui/button'
import { getCampaignContactability } from '@/lib/campaign-contactability'
import type { CampaignContactability } from '@/lib/campaign-contactability'
import type { ContactoExcluidoBot } from '@/lib/exclusiones-bot-texto'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

type CampaignDetailPageProps = {
  params: Promise<{ id: string }>
}

function toVariableMappings(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}

  return Object.fromEntries(
    Object.entries(value).map(([key, mappedValue]) => [key, String(mappedValue ?? '')]),
  )
}

export default async function CampaignDetailPage({ params }: CampaignDetailPageProps) {
  const { id } = await params

  // La contactabilidad no depende de la campaña cargada: se calcula en paralelo.
  const contactabilityPromise: Promise<CampaignContactability | null> =
    getCampaignContactability(id).catch((error) => {
      console.warn('[CampaignDetail] no se pudo calcular contactabilidad:', (error as Error).message)
      return null
    })

  // De cada contacto solo se traen las columnas que pinta la tabla. Traer la
  // fila completa (con personalized_message y todo el cliente) mandaba ~10 MB
  // al navegador en campañas de ~5.000 contactos y la página no terminaba de cargar.
  const rawCampaign = await prisma.campaign.findUnique({
    where: { id },
    include: {
      template: { select: { nombre: true, contenido: true } },
      campaignContacts: {
        select: {
          id: true,
          sendStatus: true,
          sentAt: true,
          deliveredAt: true,
          readAt: true,
          failedAt: true,
          failureReason: true,
          cliente: {
            select: {
              id: true,
              codigoAsociado: true,
              nombre: true,
              telefono: true,
              segmento: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  })

  const campaign = rawCampaign
    ? {
      ...rawCampaign,
        variableMappings: toVariableMappings(rawCampaign.variableMappings),
        excluidosBot: Array.isArray(rawCampaign.excluidos_bot)
          ? (rawCampaign.excluidos_bot as unknown as ContactoExcluidoBot[])
          : [],
      }
    : null

  if (!campaign) {
    return (
      <AppLayout>
        <div className="p-4 text-center sm:p-8">
          <h1 className="text-2xl font-bold mb-4">Campaña no encontrada</h1>
          <Link href="/campaigns">
            <Button>Volver a Campañas</Button>
          </Link>
        </div>
      </AppLayout>
    )
  }

  const contactability = await contactabilityPromise

  return (
    <AppLayout>
      <div className="space-y-6 p-4 sm:p-6 lg:space-y-8 lg:p-8">
        <div className="flex items-start gap-2 sm:items-center sm:gap-4">
          <Link href="/campaigns">
            <Button variant="ghost" size="sm" className="gap-2">
              <ArrowLeft className="w-4 h-4" />
              <span className="hidden sm:inline">Volver</span>
            </Button>
          </Link>
          <div className="flex-1">
            <h1 className="break-words text-2xl font-bold text-foreground sm:text-3xl">{campaign.nombre}</h1>
            <p className="text-muted-foreground mt-1">
              Creada el {new Date(campaign.createdAt).toLocaleDateString()}
            </p>
          </div>
        </div>

        <CampaignDetailView
          campaign={campaign}
          contactability={contactability}
        />
      </div>
    </AppLayout>
  )
}
