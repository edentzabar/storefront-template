import { AnnouncementBar } from "@/components/site/announcement-bar";
import { Header } from "@/components/site/header";
import { Footer } from "@/components/site/footer";
import { KodMaxCredit } from "@/components/site/kodmax-credit";
import { CookieBanner } from "@/components/site/cookie-banner";
import { CartDrawer } from "@/components/site/cart-drawer";
import { PopupOrchestrator } from "@/components/site/popup-orchestrator";
import { StoreAnalytics } from "@/components/site/store-analytics";
import { ChatbotWidget } from "@/components/site/chatbot-widget";
import { ShopSettingsProvider } from "@/components/site/shop-settings-provider";
import { getActivePopups } from "@/lib/popups";
import { getSiteSettings } from "@/lib/site-settings";

export default async function StorefrontLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // No session here: reading cookies in the layout made every storefront page
  // render on the server on every visit. The popups check it in the browser.
  const [popups, settings] = await Promise.all([
    getActivePopups(),
    getSiteSettings(),
  ]);

  return (
    <ShopSettingsProvider
      value={{
        freeShippingMin: settings.shop.freeShippingMin,
        shippingFee: settings.shop.shippingFee,
        shippingDays: settings.shop.shippingDays,
        warranty: settings.shop.warranty,
        returnDays: settings.shop.returnDays,
      }}
    >
      <AnnouncementBar />
      <Header />
      <div className="flex-1 flex flex-col">{children}</div>
      <Footer />
      <KodMaxCredit />
      <CartDrawer />
      <PopupOrchestrator popups={popups} />
      {settings.chatbot.enabled && (
        <ChatbotWidget
          welcomeMessage={settings.chatbot.welcomeMessage}
          position={settings.chatbot.position}
        />
      )}
      {/* Renders only until the visitor makes a consent choice; gated
          via the client-side persisted store. */}
      <CookieBanner />
      <StoreAnalytics />
    </ShopSettingsProvider>
  );
}
