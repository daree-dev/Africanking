"use client";
import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { useWallet } from "@/lib/wallet-context"
import { useI18n } from "@/lib/i18n-context"
import { useCertificateStats } from "@/hooks/useCertificateStats"
import { useCertificates, type Certificate } from "@/hooks/useCertificates"
import { Sidebar } from "@/components/sidebar"
import { DashboardHeader } from "@/components/dashboard-header"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { ArrowLeft, Award, Zap, Flame, Leaf, Clock, ExternalLink, ChevronDown, ChevronUp, AlertCircle, Lock } from "lucide-react"
import { InfoTooltip } from "@/components/shared/info-tooltip"
import { Spinner } from "@/components/ui/spinner"
import { useAuth } from "@/lib/auth-context"
import { RetireCertificateModal } from "@/components/modals/retire-certificate-modal"
import { getStellarExpertUrl } from "@/lib/utils"
import { CertificateStatCard } from "@/components/certificates/certificate-stat-card"

type CertificateStatusFilter = "all" | "pending" | "available" | "retired"

function formatDate(isoString: string): string {
  return new Date(isoString).toLocaleDateString("es-ES", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function StatusBadge({
  status,
  t,
}: {
  status: string;
  t: (key: string) => string;
}) {
  const styles: Record<string, string> = {
    pending: "bg-solar-yellow/10 text-solar-yellow border-solar-yellow/20",
    available: "bg-energy-green/10 text-energy-green border-energy-green/20",
    retired: "bg-solar-orange/10 text-solar-orange border-solar-orange/20",
  };
  return (
    <span
      className={`text-xs font-medium px-2 py-1 rounded-full border ${styles[status] || "bg-muted text-muted-foreground"}`}
    >
      {t(`certificates.status.${status}`)}
    </span>
  );
}

function CertificateCard({ cert, t, onRetire }: { cert: Certificate; t: (key: string) => string; onRetire?: (cert: Certificate) => void }) {
  const [expanded, setExpanded] = useState(false)
  const isLegacy = cert.status === "retired"

  return (
    <Card className="border border-border">
      <CardContent className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <Link
                href={`/certificates/${cert.id}`}
                className="font-medium text-sm truncate hover:text-energy-green transition-colors"
              >
                {cert.cooperatives?.name || cert.cooperative_id}
              </Link>
              <StatusBadge status={cert.status} t={t} />
              {isLegacy && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full border border-muted-foreground/30 text-muted-foreground">
                  <Lock className="w-3 h-3" aria-hidden="true" />
                  {t("certificates.legacyReadOnly")}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("certificates.period")}:{" "}
              {formatDate(cert.generation_period_start)} —{" "}
              {formatDate(cert.generation_period_end)}
            </p>
            <div className="flex items-center gap-4 mt-2">
              <span className="text-sm font-semibold">
                {cert.total_kwh.toLocaleString()} kWh
              </span>
              <span className="text-xs text-muted-foreground capitalize">
                {cert.technology}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {cert.status === "available" && onRetire && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onRetire(cert)}
                className="text-solar-orange border-solar-orange/30 hover:bg-solar-orange/10"
              >
                <Flame className="w-3.5 h-3.5 mr-1" />
                {t("retire.title")}
              </Button>
            )}
            {cert.mint_tx_hash && (
              <a
                href={getStellarExpertUrl(cert.mint_tx_hash)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-web3-purple hover:text-web3-purple/80 transition-colors"
                title={t("certificates.viewOnStellar")}
              >
                <ExternalLink className="w-4 h-4" />
              </a>
            )}
            <button
              onClick={() => setExpanded(!expanded)}
              aria-expanded={expanded}
              aria-label={t("certificates.toggleDetails")}
              className="text-muted-foreground hover:text-foreground transition-colors p-1"
            >
              {expanded ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>

        {expanded && (
          <div className="mt-4 pt-4 border-t border-border space-y-2 text-xs">
            {isLegacy && (
              <p className="text-muted-foreground italic">
                {t("certificates.legacyReadOnlyHint")}
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <span className="text-muted-foreground">ID:</span>
                <p className="font-mono truncate">{cert.id}</p>
              </div>
              {cert.location && (
                <div>
                  <span className="text-muted-foreground">Ubicación:</span>
                  <p>{cert.location}</p>
                </div>
              )}
              {cert.mint_tx_hash && (
                <div className="col-span-2">
                  <span className="text-muted-foreground">Mint TX:</span>
                  <p className="font-mono truncate">{cert.mint_tx_hash}</p>
                </div>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function CertificatesPage() {
  const { isConnected } = useWallet();
  const { isAuthenticated, session, isLoading: authLoading } = useAuth();
  const { t } = useI18n();
  const router = useRouter();

  const [techFilter, setTechFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] =
    useState<CertificateStatusFilter>("all");
  const [retireCert, setRetireCert] = useState<Certificate | null>(null);

  const {
    stats,
    loading: statsLoading,
    error: statsError,
    refetch: refetchStats,
  } = useCertificateStats();
  const {
    certificates,
    loading: certsLoading,
    error: certsError,
    refetch,
  } = useCertificates({
    technology: techFilter === "all" ? undefined : techFilter,
    status: statusFilter === "all" ? undefined : statusFilter,
  });

  const handleStatusQuickFilter = (
    nextStatus: "all" | "pending" | "available" | "retired",
  ) => {
    if (nextStatus === "all") {
      setStatusFilter("all");
      return;
    }
    setStatusFilter((current) => (current === nextStatus ? "all" : nextStatus));
  };

  const handleRetireSuccess = async () => {
    await Promise.all([refetch(), refetchStats()]);
  };

  useEffect(() => {
    if (!authLoading && !isConnected && !session) {
      router.push("/");
    }
  }, [isConnected, session, authLoading, router]);

  if (!isConnected && !session) return null;

  // Extract unique technologies from certificates for filter
  const technologies = [...new Set(certificates.map((c) => c.technology))];

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />

      <main className="md:ml-64">
        <DashboardHeader />

        <div className="p-4 md:p-6 space-y-6">
          <Button
            onClick={() => router.push("/dashboard")}
            variant="ghost"
            className="mb-2 hover:bg-muted"
          >
            <ArrowLeft className="w-4 h-4 mr-2" />
            {t("common.back")}
          </Button>

          <div className="space-y-1">
            <h1 className="text-2xl md:text-3xl font-bold flex items-center gap-2">
              <Award className="w-7 h-7 text-energy-green" />
              {t("certificates.title")}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t("certificates.memberAllocationSubtitle")}
            </p>
          </div>

          {/* Compact Stats */}
          {stats && !statsError && (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">
              <CertificateStatCard
                label={t("certificates.stats.total")}
                value={stats.total}
                icon={<Award className="w-4 h-4" />}
              />
              <CertificateStatCard
                label={t("certificates.stats.available")}
                value={stats.available}
                icon={<Zap className="w-4 h-4" />}
              />
              <CertificateStatCard
                label={t("certificates.stats.pending")}
                value={stats.pending}
                icon={<Clock className="w-4 h-4" />}
              />
              <CertificateStatCard
                label={t("certificates.stats.retired")}
                value={stats.retired}
                icon={<Flame className="w-4 h-4" />}
              />
              <CertificateStatCard
                label={t("certificates.stats.totalKwh")}
                value={stats.total_kwh.toLocaleString()}
                icon={<Leaf className="w-4 h-4" />}
              />
            </div>
          )}

          {/* Filters */}
          <div className="flex flex-col sm:flex-row gap-3">
            <Select value={techFilter} onValueChange={setTechFilter}>
              <SelectTrigger className="w-full sm:w-48">
                <SelectValue placeholder={t("certificates.filter.technology")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("certificates.filter.allTechnologies")}</SelectItem>
                {technologies.map((tech) => (
                  <SelectItem key={tech} value={tech} className="capitalize">
                    {tech}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="flex gap-2 flex-wrap">
              {(["all", "pending", "available", "retired"] as CertificateStatusFilter[]).map(
                (status) => (
                  <Button
                    key={status}
                    size="sm"
                    variant={statusFilter === status ? "default" : "outline"}
                    onClick={() => handleStatusQuickFilter(status)}
                  >
                    {t(`certificates.status.${status}`)}
                  </Button>
                ),
              )}
            </div>
          </div>

          {/* List */}
          {certsLoading ? (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : certsError ? (
            <Card className="border-destructive/30">
              <CardContent className="p-6 flex items-center gap-3 text-sm text-destructive">
                <AlertCircle className="w-4 h-4" />
                {t("certificates.error.load")}
              </CardContent>
            </Card>
          ) : certificates.length === 0 ? (
            <Card>
              <CardContent className="p-8 text-center text-sm text-muted-foreground">
                {t("certificates.empty")}
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-3">
              {certificates.map((cert) => (
                <CertificateCard
                  key={cert.id}
                  cert={cert}
                  t={t}
                  onRetire={setRetireCert}
                />
              ))}
            </div>
          )}
        </div>
      </main>

      {retireCert && (
        <RetireCertificateModal
          certificate={retireCert}
          onClose={() => setRetireCert(null)}
          onSuccess={handleRetireSuccess}
        />
      )}
    </div>
  );
}
