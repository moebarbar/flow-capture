import { useEffect, useMemo, useState } from "react";
import { useRoute } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Lock, Eye, EyeOff, AlertCircle, FileText, Loader2, Globe,
  Clock, List, GalleryHorizontal, ChevronLeft, ChevronRight,
} from "lucide-react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { StepAnnotator } from "@/components/StepAnnotator";
import { StepFigure, hasStepGeometry } from "@/components/StepFigure";

type SharedGuideInfo = {
  title: string;
  requiresPassword: boolean;
  guideId?: number;
  availableLanguages?: Array<{ code: string; name: string }>;
};

type SharedStep = {
  id: number;
  order: number;
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  thumbUrl?: string | null;
  actionType: string;
  metadata: any;
};

type SharedGuideContent = {
  guide: {
    id: number;
    title: string;
    description: string | null;
    coverImageUrl: string | null;
  };
  branding?: {
    logoUrl: string | null;
    accentColor: string | null;
  };
  steps: SharedStep[];
  translations?: {
    guide?: { title: string; description: string | null };
    steps?: Array<{ stepId: number; title: string | null; description: string | null }>;
  };
};

type ViewMode = "doc" | "walk";

const DEFAULT_ACCENT = "#6366f1";

function StepImage({
  step,
  stepNumber,
  accent,
  animate,
  lazy,
}: {
  step: SharedStep;
  stepNumber: number;
  accent: string;
  animate?: boolean;
  lazy?: boolean;
}) {
  if (!step.imageUrl) return null;
  if (hasStepGeometry(step.metadata)) {
    return (
      <StepFigure
        key={step.id}
        imageUrl={step.imageUrl}
        metadata={step.metadata}
        stepNumber={stepNumber}
        zoom="auto"
        accentColor={accent}
        animate={animate}
        lazy={lazy}
        placeholderUrl={step.thumbUrl || null}
        className="w-full rounded-lg"
      />
    );
  }
  return (
    <div className="aspect-video bg-muted relative rounded-lg overflow-hidden">
      <StepAnnotator
        key={step.id}
        imageUrl={step.imageUrl}
        annotations={(step.metadata as any)?.annotations || []}
        editable={false}
        imgClassName="w-full h-full object-contain"
      />
    </div>
  );
}

export default function SharedGuidePage() {
  const [, params] = useRoute("/share/:token");
  const token = params?.token || "";

  const [password, setPassword] = useState("");
  const [verifiedPassword, setVerifiedPassword] = useState<string>("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guideContent, setGuideContent] = useState<SharedGuideContent | null>(null);
  const [currentStep, setCurrentStep] = useState(0);
  const [selectedLocale, setSelectedLocale] = useState<string>("en");
  // Document mode for reading/printing (desktop default); Walkthrough for
  // one-step-at-a-time with keyboard arrows (mobile default).
  const [mode, setMode] = useState<ViewMode>(() =>
    typeof window !== "undefined" && window.innerWidth < 768 ? "walk" : "doc"
  );

  const { data: shareInfo, isLoading: infoLoading, isError: infoError } = useQuery<SharedGuideInfo>({
    queryKey: ['/api/share', token],
    queryFn: async () => {
      const res = await fetch(`/api/share/${token}`);
      if (!res.ok) throw new Error("Flow not found");
      return res.json();
    },
    enabled: !!token,
    retry: false,
  });

  const verifyMutation = useMutation({
    mutationFn: async ({ password, locale }: { password: string; locale?: string }) => {
      const res = await fetch(`/api/share/${token}/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, locale }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "Access denied");
      }
      return res.json() as Promise<SharedGuideContent>;
    },
    onSuccess: (data, variables) => {
      setGuideContent(data);
      setError(null);
      if (variables.password) {
        setVerifiedPassword(variables.password);
      }
    },
    onError: (err: Error) => {
      setError(err.message);
    },
  });

  const sortedSteps = useMemo(
    () => (guideContent ? [...guideContent.steps].sort((a, b) => a.order - b.order) : []),
    [guideContent]
  );

  const displayContent = useMemo(() => {
    const translations = guideContent?.translations;
    const getStepContent = (step: SharedStep) => {
      const t = translations?.steps?.find(x => x.stepId === step.id);
      return { ...step, title: t?.title || step.title, description: t?.description ?? step.description };
    };
    return {
      guideTitle: translations?.guide?.title || guideContent?.guide.title || "",
      guideDesc: translations?.guide?.description ?? guideContent?.guide.description ?? null,
      getStepContent,
    };
  }, [guideContent, selectedLocale]);

  // Keyboard navigation in Walkthrough mode
  useEffect(() => {
    if (mode !== "walk" || !guideContent) return;
    const onKey = (e: KeyboardEvent) => {
      // Ignore arrows aimed at a control (language Select, inputs) or carrying
      // modifiers (Alt+Left = browser back gesture)
      if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" ||
                t.isContentEditable || t.closest('[role="listbox"], [role="combobox"]'))) return;
      if (e.key === "ArrowRight") setCurrentStep(s => Math.min(sortedSteps.length - 1, s + 1));
      if (e.key === "ArrowLeft") setCurrentStep(s => Math.max(0, s - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, guideContent, sortedSteps.length]);

  const handleLocaleChange = (locale: string) => {
    const previous = selectedLocale;
    setSelectedLocale(locale);
    if (guideContent) {
      verifyMutation.mutate(
        { password: verifiedPassword, locale },
        {
          // A failed translation fetch would otherwise leave the Select on the
          // new language while the content silently stays in the old one
          onError: () => setSelectedLocale(previous),
        }
      );
    }
  };

  const handleSubmitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    verifyMutation.mutate({ password, locale: selectedLocale !== 'en' ? selectedLocale : undefined });
  };

  const handleAccessNoPassword = () => {
    verifyMutation.mutate({ password: "", locale: selectedLocale !== 'en' ? selectedLocale : undefined });
  };

  if (infoLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (infoError || !shareInfo) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <Card className="w-full max-w-md">
          <CardHeader className="text-center">
            <AlertCircle className="h-12 w-12 mx-auto text-destructive mb-4" />
            <CardTitle>Flow Not Found</CardTitle>
            <CardDescription>
              This flow may have been removed or the link is invalid.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  if (!guideContent) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-muted/30 p-4">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
        >
          <Card className="w-full max-w-md">
            <CardHeader className="text-center">
              <FileText className="h-12 w-12 mx-auto text-primary mb-4" />
              <CardTitle>{shareInfo.title}</CardTitle>
              <CardDescription>
                {shareInfo.requiresPassword
                  ? "This flow is password protected. Enter the password to view."
                  : "Click below to view this flow."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {shareInfo.requiresPassword ? (
                <form onSubmit={handleSubmitPassword} className="space-y-4">
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter password"
                      className="pl-10 pr-10"
                      autoFocus
                      data-testid="input-share-verify-password"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="absolute right-0 top-0 h-full px-3"
                      onClick={() => setShowPassword(!showPassword)}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </Button>
                  </div>

                  {error && (
                    <div className="flex items-center gap-2 text-sm text-destructive">
                      <AlertCircle className="h-4 w-4" />
                      {error}
                    </div>
                  )}

                  <Button
                    type="submit"
                    className="w-full"
                    disabled={!password || verifyMutation.isPending}
                    data-testid="button-verify-password"
                  >
                    {verifyMutation.isPending ? (
                      <>
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                        Verifying...
                      </>
                    ) : (
                      "View Flow"
                    )}
                  </Button>
                </form>
              ) : (
                <Button
                  onClick={handleAccessNoPassword}
                  className="w-full"
                  disabled={verifyMutation.isPending}
                  data-testid="button-access-guide"
                >
                  {verifyMutation.isPending ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Loading...
                    </>
                  ) : (
                    "View Flow"
                  )}
                </Button>
              )}
            </CardContent>
          </Card>
        </motion.div>
      </div>
    );
  }

  const accent = guideContent.branding?.accentColor || DEFAULT_ACCENT;
  const logoUrl = guideContent.branding?.logoUrl || null;
  const currentStepData = sortedSteps[currentStep];
  const availableLanguages = shareInfo?.availableLanguages || [];
  const hasTranslations = availableLanguages.length > 0;
  const estMinutes = Math.max(1, Math.ceil(sortedSteps.length * 0.5));

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-50 bg-card border-b border-border">
        <div className="max-w-5xl mx-auto px-4 py-4 flex items-center justify-between gap-4">
          <div className="min-w-0 flex items-center gap-3">
            {logoUrl && (
              <img src={logoUrl} alt="" className="h-8 w-8 rounded object-contain shrink-0" />
            )}
            <div className="min-w-0">
              <h1 className="text-lg font-bold truncate" data-testid="text-guide-title">
                {displayContent.guideTitle}
              </h1>
              <div className="flex items-center gap-3 text-sm text-muted-foreground">
                <span className="flex items-center gap-1 shrink-0">
                  <Clock className="h-3.5 w-3.5" /> ~{estMinutes} min
                </span>
                <span className="shrink-0">{sortedSteps.length} steps</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {hasTranslations && (
              <Select value={selectedLocale} onValueChange={handleLocaleChange} disabled={verifyMutation.isPending}>
                <SelectTrigger className="w-36" data-testid="select-language">
                  <Globe className="h-4 w-4 mr-2" />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="en">English</SelectItem>
                  {availableLanguages.map(lang => (
                    <SelectItem key={lang.code} value={lang.code}>
                      {lang.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <div className="flex rounded-md border border-border overflow-hidden">
              <button
                onClick={() => setMode("doc")}
                className={cn(
                  "px-3 py-1.5 text-sm flex items-center gap-1.5 transition-colors",
                  mode === "doc" ? "text-white" : "text-muted-foreground hover:bg-muted"
                )}
                style={mode === "doc" ? { backgroundColor: accent } : undefined}
                title="Document view"
                data-testid="button-mode-doc"
              >
                <List className="h-4 w-4" /> Doc
              </button>
              <button
                onClick={() => setMode("walk")}
                className={cn(
                  "px-3 py-1.5 text-sm flex items-center gap-1.5 transition-colors",
                  mode === "walk" ? "text-white" : "text-muted-foreground hover:bg-muted"
                )}
                style={mode === "walk" ? { backgroundColor: accent } : undefined}
                title="Walkthrough view"
                data-testid="button-mode-walk"
              >
                <GalleryHorizontal className="h-4 w-4" /> Steps
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-8">
        {displayContent.guideDesc && (
          <p className="text-muted-foreground mb-8 max-w-2xl" data-testid="text-guide-desc">
            {displayContent.guideDesc}
          </p>
        )}

        {mode === "doc" ? (
          /* ── Document mode: every step on one scrolling, printable page ── */
          <div className="space-y-12">
            {sortedSteps.map((step, index) => {
              const t = displayContent.getStepContent(step);
              return (
                <section key={`${step.id}-${selectedLocale}`} className="break-inside-avoid">
                  <div className="flex items-start gap-3 mb-4">
                    <div
                      className="flex items-center justify-center h-8 w-8 rounded-full text-white text-sm font-bold shrink-0"
                      style={{ backgroundColor: accent }}
                    >
                      {index + 1}
                    </div>
                    <div className="min-w-0">
                      <h2 className="text-lg font-semibold" data-testid={`text-step-title-${step.id}`}>
                        {t.title || `Step ${index + 1}`}
                      </h2>
                      {t.description && (
                        <p className="text-muted-foreground text-sm mt-1" data-testid={`text-step-desc-${step.id}`}>
                          {t.description}
                        </p>
                      )}
                    </div>
                  </div>
                  <StepImage
                    step={step}
                    stepNumber={index + 1}
                    accent={accent}
                    lazy={index > 1}
                  />
                </section>
              );
            })}
          </div>
        ) : (
          /* ── Walkthrough mode: one step at a time, arrow keys navigate ── */
          <>
            {currentStepData && (() => {
              const t = displayContent.getStepContent(currentStepData);
              return (
                <motion.div
                  key={`${currentStepData.id}-${selectedLocale}`}
                  initial={{ opacity: 0, x: 20 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ duration: 0.3 }}
                >
                  <Card className="overflow-hidden">
                    <StepImage
                      step={currentStepData}
                      stepNumber={currentStep + 1}
                      accent={accent}
                      animate
                    />
                    <CardContent className="p-6">
                      <div className="flex items-start gap-4">
                        <div
                          className="flex items-center justify-center h-8 w-8 rounded-full text-white text-sm font-bold shrink-0"
                          style={{ backgroundColor: accent }}
                        >
                          {currentStep + 1}
                        </div>
                        <div className="flex-1">
                          <h2 className="text-xl font-semibold mb-2" data-testid={`text-step-title-${currentStepData.id}`}>
                            {t.title || `Step ${currentStep + 1}`}
                          </h2>
                          {t.description && (
                            <p className="text-muted-foreground" data-testid={`text-step-desc-${currentStepData.id}`}>
                              {t.description}
                            </p>
                          )}
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                </motion.div>
              );
            })()}

            <div className="flex items-center justify-between mt-8 gap-4">
              <Button
                variant="outline"
                onClick={() => setCurrentStep(Math.max(0, currentStep - 1))}
                disabled={currentStep === 0}
                data-testid="button-prev-step"
              >
                <ChevronLeft className="h-4 w-4 mr-1" /> Previous
              </Button>

              <div className="flex gap-1 flex-wrap justify-center">
                {sortedSteps.map((step, index) => (
                  <button
                    key={step.id}
                    onClick={() => setCurrentStep(index)}
                    className={cn("h-2 rounded-full transition-all", currentStep !== index && "w-2 bg-muted-foreground/30 hover:bg-muted-foreground/50")}
                    style={currentStep === index ? { width: 24, backgroundColor: accent } : undefined}
                    data-testid={`button-step-dot-${index}`}
                  />
                ))}
              </div>

              <Button
                onClick={() => setCurrentStep(Math.min(sortedSteps.length - 1, currentStep + 1))}
                disabled={currentStep === sortedSteps.length - 1}
                style={{ backgroundColor: accent }}
                data-testid="button-next-step"
              >
                Next <ChevronRight className="h-4 w-4 ml-1" />
              </Button>
            </div>
            <p className="text-center text-xs text-muted-foreground mt-3">
              Tip: use ← → arrow keys
            </p>
          </>
        )}
      </main>
    </div>
  );
}
