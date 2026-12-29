import { useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useSettingsSearchTarget } from "@/settings-search/SettingsSearchTarget.js";
import { ImageGenerationServiceSection } from "./ImageGenerationServiceSection.js";
import { ImageGallerySection } from "./ImageGallerySection.js";

export function ImageGenerationSettingsSection() {
  const { intl } = useZCodeIntl();
  const [tab, setTab] = useState<"service" | "gallery">("service");
  const { ref, highlighted } = useSettingsSearchTarget("settings.imageGeneration.title");

  return (
    <div
      ref={ref}
      className={`grid gap-6 rounded-xl transition-colors ${highlighted ? "bg-accent/40" : ""}`}
      data-testid="image-generation-settings-section"
    >
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "settings.imageGeneration.description" })}
      </p>
      <Tabs value={tab} onValueChange={(value) => setTab(value as "service" | "gallery")}>
        <TabsList>
          <TabsTrigger value="service">
            {intl.formatMessage({ id: "settings.imageGeneration.tabService" })}
          </TabsTrigger>
          <TabsTrigger value="gallery">
            {intl.formatMessage({ id: "settings.imageGeneration.tabGallery" })}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="service" className="mt-4">
          <ImageGenerationServiceSection />
        </TabsContent>
        <TabsContent value="gallery" className="mt-4">
          <ImageGallerySection />
        </TabsContent>
      </Tabs>
    </div>
  );
}
