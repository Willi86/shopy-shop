# Shopy Shop – E-handel med externa integrationer

Shopy Shop, vidareutvecklad under namnet SururHome, är en e-handelsapplikation utvecklad som en del av utbildningen Systemutvecklare vid Medieinstitutet.

Projektet bygger på en befintlig webbshop som har vidareutvecklats med externa tjänster för produktimport, produktsökning, betalningar, frakt, autentisering, e-post och molnlagring av produktbilder.

Projektets långsiktiga mål är att skapa en säker, modulär och återanvändbar e-handelsplattform.

## Deployment

- **Webbshop:** https://shopy-shop-gamma.vercel.app
- **Backend:** https://shopy-shop-q2q6.vercel.app
- **Health endpoint:** https://shopy-shop-q2q6.vercel.app/api/health
- **GitHub:** https://github.com/Willi86/shopy-shop

Frontend och backend är driftsatta separat på Vercel.

Applikationen använder Stripe i testläge. Inga riktiga pengar används vid betalningar.

## Teknikstack

### Frontend

- React
- TypeScript
- Vite 8
- CSS
- Responsivt användargränssnitt

### Backend

- Node.js 26
- Express 5
- JavaScript med ES Modules
- REST API
- Zod för datavalidering
- Jose för JWT-verifiering
- Node.js inbyggda testramverk

### Databas och externa tjänster

- Supabase – PostgreSQL och Storage
- Algolia – produktsökning
- Stripe – betalningar i testläge
- Google OAuth 2.0 och OpenID Connect – kundautentisering
- GitHub OAuth – administratörsautentisering
- Resend – transaktionell e-post
- Cloudflare Turnstile – skydd mot automatiserade förfrågningar
- Externt leverantörs-API – CSV- och XML-import
- Serverbaserad fraktintegration med mock-data
- Supabase Cron och pg_net – schemalagda bakgrundsuppgifter
- Supabase Vault – säker lagring av schemaläggarens autentiseringshemlighet
- Vercel – hosting och serverless-funktioner

## Arkitektur

```mermaid
flowchart TD
    Customer[Kundens webbläsare]
    Frontend[React och TypeScript]
    Backend[Express REST API]
    Database[(Supabase PostgreSQL)]
    Storage[Supabase Storage]
    Stripe[Stripe Checkout]
    Google[Google OAuth]
    GitHub[GitHub OAuth]
    Algolia[Algolia]
    Resend[Resend]
    Supplier[Leverantörs-API]
    Cron[Supabase Cron]

    Customer --> Frontend
    Frontend --> Backend
    Backend --> Database
    Backend --> Storage
    Backend --> Stripe
    Backend --> Google
    Backend --> GitHub
    Backend --> Algolia
    Backend --> Resend
    Backend --> Supplier
    Stripe -->|Signerad webhook| Backend
    Cron -->|Autentiserat HTTP-anrop| Backend
```

Frontend kommunicerar huvudsakligen med externa tjänster genom Express-backend.

Publika Supabase-uppgifter kan användas i frontend för funktioner som omfattas av databasens behörighetsregler. Privilegierade databasoperationer och hemliga API-nycklar hanteras på backend.

I den driftsatta miljön används Vercel-rewrites för att dirigera frontendens `/api`-anrop till backend. Detta möjliggör autentisering och API-kommunikation genom webbshoppens egen domän.

---

# Inlämningsuppgift 1 – Integrera shoppen med omvärlden

## Labb 1 – Produktimport

Administratören kan importera produktdata från en extern leverantör.

Importen stöder:

- CSV och XML.
- Validering av produktdata.
- Hantering av felaktiga poster.
- Mappning till den egna produktmodellen.
- Uppdatering av befintliga produkter.
- Rapportering av importresultat.

Produkterna lagras i Supabase.

Importlogiken är separerad från användargränssnittet för att underlätta framtida integrationer med andra leverantörer.

## Labb 2 – Produktsökning

Webbshoppen använder Algolia för produktsökning.

Sökningen sker genom Express-API:et. Backend kontrollerar och validerar sökparametrar innan förfrågningar skickas vidare till Algolia.

Integrationen stöder fritextsökning och paginering.

Genom att separera söklogiken från frontend kan söktjänsten vidareutvecklas utan omfattande förändringar i användargränssnittet.

## Labb 3 – Stripe Checkout

Stripe används för betalningar i testläge.

### Betalningsflöde

1. Kunden lägger produkter i varukorgen.
2. Backend validerar beställningen.
3. Produktpriser, antal och frakt kontrolleras på servern.
4. En obetald order registreras.
5. Backend skapar en Stripe Checkout-session.
6. Kunden skickas till Stripe för betalning.
7. Stripe skickar en signerad webhook till backend.
8. Backend verifierar betalningen och dess koppling till ordern.
9. Ordern markeras som betald.
10. Produkternas lagersaldo uppdateras.
11. Varukorgen slutförs.
12. En orderbekräftelse registreras för e-postutskick.
13. Kunden kan se beställningen och dess betalningsstatus.

Betalningsstatus bestäms inte av webbläsaren.

Backend verifierar betalningsinformationen mot Stripe och kontrollerar bland annat orderreferens, sessionsägarskap, valuta och belopp.

### Webhook-händelser

Den driftsatta backendmiljön tar emot följande Stripe-händelser:

| Händelse                                   | Funktion                                   |
| ------------------------------------------ | ------------------------------------------ |
| `checkout.session.completed`               | Hantering av slutförd Checkout-session     |
| `checkout.session.async_payment_succeeded` | Hantering av lyckad fördröjd betalning     |
| `checkout.session.async_payment_failed`    | Hantering av misslyckad fördröjd betalning |
| `checkout.session.expired`                 | Hantering av utgången Checkout-session     |

Webhook-endpoint:

```text
POST /api/stripe/webhook
```

Webhookens signatur verifieras innan betalningsinformationen behandlas.

### Betalningsavstämning

Betalningsavstämning används för att kontrollera orderns faktiska betalningsstatus mot Stripe.

Om en webhook försenas eller inte kommer fram kan backend fortfarande kontrollera betalningen genom Stripe API.

Databasfunktioner hanterar betalningsrelaterade uppdateringar atomärt för att minska risken för inkonsekventa order- och lageruppgifter.

### Idempotens och skydd mot dubbelbetalning

Betalningshanteringen är utformad för att samma betalning inte ska behandlas som en ny betalning flera gånger.

Vid upprepad behandling av en redan betald order returneras resultatet `already_paid`.

Lagersaldot ska inte minskas på nytt när samma betalning behandlas igen.

Stripe-händelser registreras i databasen för att möjliggöra spårbarhet och säker hantering av upprepade händelser.

### Avbrutna och utgångna betalningar

Checkout-systemet stöder återhämtning efter avbrutna betalningsförsök.

Backend kontrollerar den faktiska Stripe-sessionens status innan en obetald order kan avbrytas eller ersättas.

En verifierat utgången, obetald order kan få orderstatus `cancelled` samtidigt som betalningsstatus förblir `pending`.

Dessa två statusar beskriver olika saker:

- Orderstatus beskriver beställningens livscykel.
- Betalningsstatus beskriver om betalning har registrerats.

En avbruten order ska inte orsaka lageravdrag.

### Återhämtning från gästköp till kundkonto

En kund kan påbörja ett köp som gäst och därefter logga in med Google.

Systemet hanterar övergången genom att verifiera det tidigare betalningsförsöket och vid behov registrera ett nytt, kundbundet checkout-försök.

Den tidigare ordern överförs inte automatiskt till ett annat kundkonto.

Databasens behörighetskontroller och kopplingar mellan checkout-försök används för att förhindra obehörig återanvändning.

### Genomförda betalningstester

Följande funktioner har verifierats under projektets utveckling:

- Skapande av Checkout-session med status `open`.
- Lyckad betalning med sessionsstatus `complete`.
- Order med betalningsstatus `paid`.
- Registrerat lageravdrag.
- Nekad kortbetalning.
- Nytt betalningsförsök efter nekad kortbetalning.
- Hantering av utgången Checkout-session.
- Avbruten obetald order.
- Återhämtning från gästköp till inloggad kund.
- Upprepad betalningsbehandling med resultatet `already_paid`.
- Oförändrat lagersaldo vid verifierad upprepad betalningsbehandling.
- Betalning genom den driftsatta webbshoppen.
- Bibehållen kundsession efter Stripe Checkout.
- Signerad webhook till den driftsatta backendmiljön.

Den 12 december 2026 verifierades även återleverans av en befintlig Stripe-händelse. Backend registrerade händelsen som `processed` med behandlingsresultatet `already_paid`.

## Labb 4 – Produktbilder

Produktbilder lagras i Supabase Storage.

Storage-bucket:

```text
product-images
```

Administratören kan skapa, redigera och ta bort produkter samt hantera produktbilder genom administrationsgränssnittet.

Bilduppladdning sker genom Express-backend i stället för direkt från webbläsaren till Storage.

### Uppladdningsflöde

1. Administratören väljer en produktbild.
2. React skickar bilden till Express-API:et.
3. Backend verifierar administratörens behörighet.
4. Bildens format och storlek valideras.
5. Bilden laddas upp till Supabase Storage.
6. Bildens publika URL sparas i produkttabellen.
7. Bilden visas i webbshoppen.

Den ursprungliga implementationen för uppgiften stöder JPEG/JPG med en maximal filstorlek på 5 MB.

Backend använder unika filnamn för nya bilder och erbjuder en separat endpoint för borttagning av oanvända bilder.

När en produkt uppdateras kan en ny bild ersätta den gamla. När en produkt tas bort hanteras även borttagning av dess bild genom backend.

## Labb 5 – Frakt

Webbshoppen använder en serverbaserad fraktintegration med mock-data.

Fraktlogiken är separerad från frontend, vilket gör det möjligt att senare ersätta mock-tjänsten med en riktig fraktleverantör.

Integrationen hanterar bland annat:

- Postnummer.
- Leveransområden.
- Tillgängliga leveransalternativ.
- Fraktkostnader.
- Gräns för fri frakt.
- Beräknade leveransdatum.

Fraktkostnaden beräknas på backend och ingår i orderns totala belopp.

### Säkerhet i driftsatt miljö

Mock-frakt är inte automatiskt tillåten i produktionsmiljön.

För den driftsatta testbutiken måste mock-frakt uttryckligen aktiveras:

```env
ALLOW_MOCK_SHIPPING=true
```

Backend kräver dessutom att Stripe-nyckeln har formatet för en testnyckel.

Mock-frakt ska inte användas för riktiga kommersiella beställningar.

---

# Inlämningsuppgift 2 – Konton och autentisering

Kunder loggar in med Google genom OAuth 2.0 och OpenID Connect.

Administratörer använder en separat GitHub-baserad autentisering.

När en order har betalats kan kunden få en orderbekräftelse via Resend.

Autentiseringsflödena hanteras genom Express-backend. Hemliga klientuppgifter och API-nycklar exponeras inte för webbläsaren.

## 1. Inloggningsflödet med Google

1. Kunden klickar på Fortsätt med Google.
2. Webbläsaren skickas till `GET /api/auth/google`.
3. Backend skapar ett slumpmässigt `state` och sparar det tillfälligt i en HttpOnly-cookie.
4. Kunden skickas vidare till Google med behörigheterna `openid`, `email` och `profile`.
5. Kunden autentiserar sig hos Google.
6. Google skickar tillbaka kunden till backendens callback-endpoint.
7. Backend verifierar att mottaget `state` överensstämmer med det sparade värdet.
8. Backend byter authorization code mot tokens genom ett serverbaserat anrop.
9. Googles ID-token verifieras med Jose.
10. Kunduppgifterna valideras.
11. Kunden identifieras genom Googles stabila `sub`-identifierare.
12. En ny kund skapas vid behov.
13. Backend skapar webbshoppens egen kundsession.
14. Kunden skickas vidare till webbshoppen.

### Skydd mot login CSRF

OAuth-parametern `state` kopplar callbacken till en autentiseringsförfrågan som webbläsaren tidigare har startat.

Om värdena inte överensstämmer avvisas autentiseringen.

Detta skyddar mot attacker där en angripare försöker få en annan användare att logga in på fel konto.

### State och PKCE

Den ursprungliga implementationen använder `state` och ett serverbaserat kodutbyte med en hemlig klientnyckel.

Backend fungerar som en confidential client.

PKCE skulle kunna ge ytterligare skydd mot angrepp som involverar authorization codes. Det är därför en relevant framtida säkerhetsförbättring även för serverbaserade OAuth-klienter.

### Kundidentifiering

Kunder identifieras genom Googles `sub` i stället för enbart e-postadressen.

Detta är viktigt eftersom e-postadresser kan förändras.

Konton ska inte automatiskt slås samman enbart för att de har samma e-postadress.

## 2. Administratörsautentisering med GitHub

Administratörer använder ett separat GitHub OAuth-flöde.

Backend verifierar användarens GitHub-identitet och kontrollerar att användarens numeriska GitHub-ID finns bland de tillåtna administratörerna.

Tillåtna administratörer konfigureras genom:

```env
ADMIN_GITHUB_IDS=YOUR_ALLOWED_GITHUB_IDS
```

Administratörsautentisering och kundautentisering använder separata sessioner och behörigheter.

En vanlig kundsession ger inte administratörsbehörighet.

## 3. Tokens

| Token                 | Utfärdare            | Användning                       | Lagring                                    |
| --------------------- | -------------------- | -------------------------------- | ------------------------------------------ |
| Authorization code    | OAuth-leverantör     | Byts mot tokens                  | Tillfällig                                 |
| Google ID-token       | Google               | Verifiering av kundens identitet | Behandlas på backend                       |
| Google access token   | Google               | Tillgång till beviljade resurser | Inte permanent lagrad för kundinloggningen |
| Kundens sessions-JWT  | Webbshoppens backend | Kundautentisering                | HttpOnly-cookie                            |
| Administratörssession | Webbshoppens backend | Administratörsautentisering      | Separat session-cookie                     |
| OAuth state           | Webbshoppens backend | Skydd mot login CSRF             | Tillfällig cookie                          |
| Checkout-token        | Webbshoppens backend | Auktorisering av checkout-försök | Hanteras separat från kundsessionen        |

OAuth-leverantörernas tokens används på backend. Frontend behöver inte tillgång till hemliga OAuth-klientnycklar.

## 4. Sessioner och JWT

Kundautentiseringen använder en signerad JWT i en HttpOnly-cookie.

Backend kontrollerar bland annat:

- Tokenens signatur.
- Utfärdare.
- Mottagare.
- Utgångstid.
- Kundens identitet.

Cookies använder säkerhetsattribut anpassade efter lokal utveckling och driftsatt miljö.

JWT passar den serverless-baserade arkitekturen eftersom sessionens signatur kan verifieras utan att varje serverinstans behöver dela sessionsminne.

### Risker och begränsningar

En stulen JWT kan användas tills den upphör att gälla, om det inte finns en separat mekanism för återkallning.

HttpOnly minskar risken för att JavaScript direkt läser session-cookien, men skyddar inte mot alla konsekvenser av XSS.

Secure förhindrar att cookien skickas genom oskyddad HTTP-kommunikation i den driftsatta miljön.

Cookie-baserad autentisering kräver även hänsyn till CSRF och tillåtna origins.

En framtida förbättring kan vara individuellt återkallningsbara sessioner där verksamhetens säkerhetskrav motiverar det.

## 5. Mina sidor

Skyddade kundfunktioner kräver en giltig kundsession.

Backend hämtar kundens identitet från den verifierade sessionen och inte från ett godtyckligt kund-ID som skickas från webbläsaren.

Kunden kan se sina egna beställningar och deras status.

Gäster kan fortfarande handla utan konto.

Vid checkout kontrolleras både kundidentitet och de särskilda uppgifter som auktoriserar det aktuella checkout-försöket.

### Genomförda säkerhetskontroller

Följande har verifierats:

- Kundinloggning genom Google.
- Administratörsinloggning genom GitHub.
- Kundens åtkomst till egna beställningar.
- Isolering mellan kunders orderhistorik.
- Bibehållen kundsession efter Stripe Checkout.
- Avvisning av ogiltig checkout-token.
- Avvisning av ofullständiga betalningsstatusförfrågningar.
- Avvisning av checkout-återhämtning utan varukorgsautentisering.
- Avvisning av felaktig Stripe-sessionskoppling.

Ytterligare verifiering av vissa kombinationer av giltiga checkout-uppgifter och felaktig kundidentitet återstår.

## 6. Orderbekräftelse via Resend

Orderbekräftelser skickas genom Resend.

E-postintegrationen är separerad från betalningslogiken genom en adapter och en persistent outbox.

### E-postflöde

1. Backend verifierar att betalningen har genomförts.
2. Ordern markeras som betald och lageravdrag registreras.
3. En orderbekräftelse registreras i databasen.
4. En e-postprocessor hämtar och låser en tillgänglig uppgift.
5. E-postmeddelandet förbereds.
6. Meddelandet skickas till Resend med en idempotensnyckel.
7. Resultatet registreras i databasen.
8. Tillfälliga fel kan hanteras genom kontrollerade återförsök.

E-postuppgifter lagras i:

```text
order_confirmation_outbox
```

E-postmeddelandet innehåller orderinformation, produkter, antal, priser, frakt och totalsumma.

Innehållet förbereds i HTML- och textformat. Kund- och produktuppgifter hanteras på ett sätt som minskar risken för HTML-injektion.

### Idempotens

Varje orderbekräftelse har en beständig idempotensnyckel.

Det förberedda meddelandet bevaras för återförsök så att samma utskick inte ändras mellan försök.

Systemet använder en konservativ återförsöksperiod på 23 timmar.

Om det inte längre är säkert att automatiskt försöka igen markeras uppgiften för avstämning.

Detta minskar risken för dubbla utskick, men innebär inte en absolut garanti för exakt ett levererat meddelande under alla tänkbara driftfel.

### Felhantering

Ett misslyckat e-postutskick ska inte göra en redan genomförd betalning ogiltig.

E-postfel registreras separat från betalningsstatus.

Det gör att en misslyckad orderbekräftelse kan hanteras utan att betalningen eller lageravdraget behöver utföras igen.

### E-post i serverless-miljö

Vercel använder serverless-funktioner som inte kan förlita sig på permanenta bakgrundsprocesser.

Därför försöker backend behandla orderbekräftelsen i samband med slutförd betalningsavstämning.

Dessutom finns en schemalagd reservmekanism genom Supabase Cron och pg_net.

Schemaläggaren anropar:

```text
POST /api/internal/jobs/order-confirmations
```

Anropet sker var femte minut.

Endpointen skyddas med en separat Bearer-hemlighet som konfigureras på backend och i Supabase Vault.

En schemalagd körning behandlar en tillgänglig e-postuppgift.

Lokalt kan e-postprocessorn köras som en bakgrundsprocess i Express-servern.

### Verifierad e-posthantering

Den 12 december 2026 verifierades:

- Autentiserade anrop till den driftsatta e-postprocessorn.
- Automatiska anrop från Supabase Cron.
- Avvisning av felaktiga autentiseringsuppgifter genom automatiserade tester.
- Identifiering av en ogiltig Resend API-nyckel.
- Lyckat direktanrop till Resend efter byte av API-nyckel.
- Lyckad behandling av en tidigare misslyckad orderbekräftelse.

Den återställda e-postuppgiften returnerade status `sent`.

### Begränsning i testmiljön

Resends testavsändare `onboarding@resend.dev` har begränsningar för vilka mottagare som kan användas.

För en kommersiell lansering krävs en verifierad avsändardomän och lämplig e-postkonfiguration.

## 7. Timeouts och datavalidering

Externa integrationer använder validering och felhantering för att minska risken för att oväntade svar orsakar fel i applikationen.

Zod används för att kontrollera inkommande data och relevanta svar från externa tjänster.

Timeouts används i externa anrop där det behövs.

Felmeddelanden till användaren ska vara begripliga och inte exponera hemliga nycklar eller interna säkerhetsuppgifter.

---

# Kom igång lokalt

## Förutsättningar

- Node.js 26.
- npm 12.
- Git.
- Supabase-projekt med nödvändigt databasschema.
- Stripe-konto i testläge.
- Algolia-konto.
- Google OAuth-konfiguration.
- GitHub OAuth-konfiguration.
- Resend-konto.
- Tillgång till leverantörens API för produktimport.

## 1. Klona projektet

```bash
git clone https://github.com/Willi86/shopy-shop.git
cd shopy-shop
```

Repositoryt kan vara privat. Behörighet krävs i så fall för att klona det.

## 2. Installera beroenden

Kör från projektets rotmapp:

```bash
npm ci
npm --prefix server ci
```

Detta installerar beroenden enligt projektets befintliga lockfiler.

## 3. Konfigurera miljövariabler

Frontend och backend använder separata miljövariabler.

Exempelfiler:

```text
.env.example
server/.env.example
```

Kopiera exempelfilerna vid en ny installation:

```powershell
Copy-Item .env.example .env
Copy-Item server/.env.example server/.env
```

Skriv inte över befintliga miljöfiler om projektet redan är konfigurerat.

### Frontend

Exempel på lokal konfiguration:

```env
VITE_SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
VITE_SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
VITE_API_URL=http://localhost:3001
VITE_TURNSTILE_SITE_KEY=YOUR_PUBLIC_SITE_KEY
```

### Backend

Följande är en översikt över centrala miljövariabler. Projektets exempelfiler och aktuella backendkonfiguration ska också kontrolleras vid en ny installation.

```env
PORT=3001
FRONTEND_ORIGIN=http://localhost:5173

SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_PUBLISHABLE_KEY=YOUR_PUBLISHABLE_KEY
SUPABASE_SERVICE_ROLE_KEY=YOUR_SERVICE_ROLE_KEY

STRIPE_SECRET_KEY=sk_test_REPLACE_ME
STRIPE_WEBHOOK_SECRET=whsec_REPLACE_ME

GOOGLE_CLIENT_ID=YOUR_GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET=YOUR_GOOGLE_CLIENT_SECRET
GOOGLE_CALLBACK_URL=http://localhost:3001/api/auth/google/callback

GITHUB_CLIENT_ID=YOUR_GITHUB_CLIENT_ID
GITHUB_CLIENT_SECRET=YOUR_GITHUB_CLIENT_SECRET
GITHUB_CALLBACK_URL=http://localhost:3001/api/auth/github/callback
ADMIN_GITHUB_IDS=YOUR_ALLOWED_GITHUB_IDS

CUSTOMER_SESSION_SECRET=YOUR_RANDOM_SECRET
ADMIN_SESSION_SECRET=YOUR_RANDOM_SECRET
CHECKOUT_TOKEN_SECRET=YOUR_RANDOM_SECRET
API_SECURITY_SECRET=YOUR_RANDOM_SECRET

ALGOLIA_APP_ID=YOUR_ALGOLIA_APP_ID
ALGOLIA_WRITE_API_KEY=YOUR_ALGOLIA_API_KEY
ALGOLIA_INDEX_NAME=YOUR_INDEX_NAME

SUPPLIER_API_BASE_URL=YOUR_SUPPLIER_URL
SUPPLIER_API_KEY=YOUR_SUPPLIER_API_KEY
SUPPLIER_INDUSTRY=YOUR_SUPPLIER_INDUSTRY
SUPPLIER_CURRENCY=EUR

RESEND_API_KEY=YOUR_RESEND_API_KEY
EMAIL_FROM=onboarding@resend.dev
ORDER_CONFIRMATION_CRON_SECRET=YOUR_RANDOM_SECRET

TURNSTILE_SECRET_KEY=YOUR_TURNSTILE_SECRET
TURNSTILE_ALLOWED_HOSTNAMES=localhost

ALLOW_MOCK_SHIPPING=true
SUPPORT_INBOUND_ENABLED=false
PAYMENT_RECONCILIATION_ENABLED=false
```

Vissa funktioner, exempelvis supportintegrationer, kräver ytterligare miljövariabler.

Platshållarna ovan är inte giltiga autentiseringsuppgifter.

För hemligheter som kräver 64 hexadecimala tecken kan ett kryptografiskt slumpmässigt värde genereras med Node.js:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Använd separata hemligheter för separata säkerhetsfunktioner.

### Säkerhet för miljövariabler

- Lägg aldrig riktiga hemligheter i `.env.example`.
- Publicera aldrig privata `.env`-filer på GitHub.
- Variabler som börjar med `VITE_` exponeras för webbläsaren.
- Supabase service-role-nyckeln får endast användas på backend.
- Stripes hemliga nycklar får endast användas på backend.
- OAuth client secrets får endast användas på backend.
- Resends API-nyckel får endast användas på backend.
- Kontrollera att `.gitignore` utesluter privata miljöfiler.
- Använd separata konfigurationer för lokal utveckling och deployment.

## 4. Databas

Projektet använder PostgreSQL genom Supabase.

Databasen innehåller bland annat produkter, kunder, varukorgar, ordrar, checkout-försök, Stripe-sessioner, webhook-händelser och e-postuppgifter.

Vissa kritiska funktioner hanteras genom PostgreSQL-funktioner och transaktioner.

Databasens privata migrations- och säkerhetskopior förvaras separat från utbildningsrepositoryt.

En fullständig nyinstallation kräver därför tillgång till det korrekta databasschemat och dess funktioner.

## 5. Starta backend

Från projektets rotmapp:

```bash
npm --prefix server run dev
```

Backend använder normalt:

```text
http://localhost:3001
```

Health endpoint:

```text
http://localhost:3001/api/health
```

## 6. Starta frontend

Öppna en separat terminal i projektets rotmapp:

```bash
npm run dev
```

Frontend använder normalt:

```text
http://localhost:5173
```

## 7. Testa Stripe lokalt

Stripe CLI används för att vidarebefordra webhook-händelser till den lokala backendmiljön.

```powershell
stripe listen --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed --forward-to http://localhost:3001/api/stripe/webhook
```

Använd webhook-hemligheten från den aktuella Stripe CLI-sessionen i den lokala backendmiljön.

```env
STRIPE_WEBHOOK_SECRET=whsec_REPLACE_ME
```

Starta om backend efter ändringen.

Den lokala webhook-hemligheten ska inte förväxlas med den driftsatta webhookens signeringshemlighet.

### Testkort för lyckad betalning

```text
Kortnummer: 4242 4242 4242 4242
Utgångsdatum: Valfritt framtida datum
CVC: 123
```

### Testkort för nekad betalning

```text
Kortnummer: 4000 0000 0000 0002
Utgångsdatum: Valfritt framtida datum
CVC: 123
```

Inga riktiga pengar används vid testbetalningarna.

---

# Deployment och driftsättning

Frontend och backend körs som separata Vercel-projekt.

## Frontend

Projekt:

```text
shopy-shop
```

Publik adress:

```text
https://shopy-shop-gamma.vercel.app
```

Frontendens API-anrop går genom webbshoppens egen domän.

```env
VITE_API_URL=https://shopy-shop-gamma.vercel.app
```

Detta är viktigt för att kundens och administratörens sessioner ska fungera korrekt tillsammans med webbshoppens API-anrop.

## Backend

Projekt:

```text
shopy-shop-q2q6
```

Publik adress:

```text
https://shopy-shop-q2q6.vercel.app
```

Centrala deployment-specifika inställningar:

```env
FRONTEND_ORIGIN=https://shopy-shop-gamma.vercel.app

GOOGLE_CALLBACK_URL=https://shopy-shop-gamma.vercel.app/api/auth/google/callback

GITHUB_CALLBACK_URL=https://shopy-shop-gamma.vercel.app/api/auth/github/callback

TURNSTILE_ALLOWED_HOSTNAMES=shopy-shop-gamma.vercel.app

ALLOW_MOCK_SHIPPING=true
```

Hemliga nycklar konfigureras i Vercels Environment Variables.

Den driftsatta testmiljön använder Stripe-testnycklar.

## Stripe webhook

```text
https://shopy-shop-q2q6.vercel.app/api/stripe/webhook
```

Webhooken är aktiverad i Stripe-testmiljön.

Backendens `STRIPE_WEBHOOK_SECRET` ska motsvara denna destinations signeringshemlighet.

## Schemalagd e-posthantering

Supabase Cron anropar den driftsatta e-postprocessorn var femte minut.

Schemaläggarens hemlighet lagras i Supabase Vault och motsvarande backendvariabel konfigureras i Vercel.

Inga autentiseringshemligheter publiceras i detta repository.

---

# Testning och kvalitetssäkring

## Automatiserade backendtester

Kör från projektets rotmapp:

```bash
npm --prefix server test
```

Betalningsrelaterade tester kan köras separat:

```bash
npm --prefix server run test:payments
```

## TypeScript

```bash
npx tsc --noEmit
```

## Produktionsbygge

```bash
npm run build
```

## Senaste verifierade testresultat

Datum: 12 december 2026.

| Kontroll                        | Resultat              |
| ------------------------------- | --------------------- |
| Backendtester                   | 109 av 109 godkända   |
| Misslyckade backendtester       | 0                     |
| Överhoppade backendtester       | 0                     |
| TypeScript                      | Inga rapporterade fel |
| Produktionsbygge                | Godkänt               |
| Driftsatt frontend              | Verifierad            |
| Driftsatt backend               | Verifierad            |
| Google-inloggning               | Verifierad            |
| GitHub-administratörsinloggning | Verifierad            |
| Stripe Checkout                 | Verifierad i testläge |
| Stripe webhook                  | Verifierad i testläge |
| Upprepad betalningsbehandling   | Verifierad            |
| Kundsession efter checkout      | Verifierad            |
| E-postprocessor                 | Verifierad            |
| Automatisk schemaläggare        | Verifierad            |

Backendtesterna omfattar bland annat betalningsåterhämtning, hantering av Stripe-sessioner, supportfunktioner och autentisering av den schemalagda e-postprocessorn.

Manuella integrationstester har även genomförts genom Postman, Stripe Dashboard, Supabase och den driftsatta webbshoppen.

## Kända begränsningar och fortsatt arbete

Projektet är en fungerande driftsatt testbutik, inte en färdig kommersiell produktionstjänst.

Följande återstår eller behöver vidareutvecklas:

- Fullständig verifiering av samtidiga förstabetalningar.
- Fullständig verifiering av samtidig första registrering av ersättningsförsök.
- Ytterligare HTTP-baserade kontroller av checkout-auktorisering mellan olika kundidentiteter.
- Riktig fraktleverantör.
- Stripe i live-läge.
- Verifierad avsändardomän för e-post.
- Fullständig kommersiell övervakning och driftberedskap.
- Förbättrad prestanda genom lazy loading och code splitting.

Produktionsbygget är godkänt men Vite rapporterar en varning om JavaScript-paketets storlek.

Den senaste byggda JavaScript-filen var cirka 785 KB minifierad och 213 KB gzip-komprimerad.

Detta planeras att förbättras genom koduppdelning i stället för att enbart höja varningsgränsen.

---

# Reflektion – Integration av tredjepartssystem

## 1. Integrationsmodeller och varför de används

I Shopy Shop använder jag flera integrationsmodeller beroende på vad den externa tjänsten erbjuder och vilken funktion som ska lösas.

Produktimporten använder ett REST-baserat leverantörs-API som levererar filer i CSV- och XML-format. Dessa format passar produktkataloger eftersom flera produkter kan överföras samtidigt och sedan omvandlas till min egen datamodell.

Algolia används för produktsökning. Min backend kommunicerar med söktjänsten och returnerar resultatet i ett format som passar webbshoppen. Det gör att sökningen kan vidareutvecklas utan att frontend behöver känna till alla detaljer om Algolia.

Stripe kombinerar API-anrop, redirect och webhooks. Express skapar betalningssessionen, kunden genomför betalningen hos Stripe och Stripe skickar därefter en webhook. Webhooken är viktig eftersom betalningsstatus inte ska bestämmas av vad webbläsaren visar.

Supabase används för databasåtkomst och lagring av produktbilder. Bilderna ligger i molnlagring medan produktinformationen innehåller referenser till dem.

Google och GitHub använder OAuth-baserade autentiseringsflöden. Detta gör det möjligt att autentisera användare utan att webbshoppen själv behöver hantera deras lösenord hos dessa tjänster.

Resend används för transaktionell e-post. Genom en persistent outbox separeras e-postutskick från den kritiska betalningshanteringen.

## 2. Varför externa anrop går via Express

Jag använder Express som mellanlager mellan React och externa tjänster.

Den största anledningen är säkerhet. Hemliga API-nycklar ska finnas på servern och aldrig exponeras i webbläsaren.

Backend kan också validera inkommande data, kontrollera behörigheter och hantera fel innan information skickas vidare.

Vid betalningar är detta särskilt viktigt. Kunden ska exempelvis inte kunna ändra en produkts pris genom att manipulera informationen som skickas från frontend.

En annan fördel är att jag kan byta extern leverantör utan att behöva bygga om hela användargränssnittet.

## 3. Varför jag använder externa tjänster

Jag valde att integrera befintliga tjänster eftersom de löser komplexa problem som annars skulle kräva mycket utveckling och underhåll.

Att bygga en egen sökmotor med stavfelstolerans och effektiv indexering skulle vara betydligt mer komplicerat än att använda Algolia.

Stripe hanterar betalningsinfrastruktur och kortbetalningar. Att utveckla motsvarande lösning själv skulle innebära stora krav på säkerhet, regelefterlevnad och drift.

Supabase förenklar både databasåtkomst och lagring av bilder. Jag behöver inte utveckla ett eget lagringssystem med filhantering och publika bildadresser.

Leverantörsintegrationen gör att jag kan importera produktkataloger automatiskt i stället för att registrera produkterna manuellt.

OAuth-baserad autentisering minskar behovet av att själv hantera användarnas lösenord.

Resend gör det möjligt att skicka transaktionell e-post utan att utveckla och drifta en egen e-postserver.

## 4. Vad händer om en extern tjänst inte fungerar?

Beroendet av externa tjänster innebär att vissa funktioner kan påverkas av driftstörningar.

Om leverantörens API inte svarar kan nya produkter inte importeras, men de produkter som redan finns i databasen kan fortfarande användas.

Om Algolia är otillgängligt påverkas produktsökningen. Webbshoppen behöver då visa ett begripligt felmeddelande i stället för att krascha.

Om Stripe inte svarar ska kunden inte få en felaktig betalningsbekräftelse. Ordern ska inte markeras som betald utan verifierad betalningsinformation.

Om en Stripe-webhook uteblir kan betalningsavstämningen kontrollera den faktiska betalningsstatusen mot Stripe.

Om Supabase Storage inte fungerar kan bilduppladdningar misslyckas. En befintlig produktbild bör behållas om en ny uppladdning inte lyckas.

Om Resend inte fungerar ska en redan genomförd betalning inte påverkas. E-postuppgiften hanteras separat och kan vid lämpliga fel återförsökas.

Dessa situationer visar varför felhantering, timeout, idempotens och tydlig återkoppling är viktiga delar av integrationsarbetet.

## 5. Risker med externa beroenden

Externa tjänster innebär både tekniska och ekonomiska risker.

En leverantör kan ändra sina priser, begränsningar eller API-villkor. En gratis tjänst kan exempelvis bli dyrare när webbshoppen får fler användare.

Det finns också en risk att API:er förändras och att integrationen måste uppdateras.

Personuppgifter behöver hanteras med hänsyn till GDPR. Vid betalningar är det särskilt viktigt att bara behandla den information som faktiskt behövs och att undvika att lagra känsliga kortuppgifter i den egna applikationen.

Hemliga API-nycklar kan upphöra att fungera eller behöva bytas ut. Det är därför viktigt att skilja mellan fel i den egna applikationen och autentiseringsfel hos en extern leverantör.

Jag minskar beroendet genom att samla integrationslogiken i backend och hålla externa tjänsters detaljer separerade från användargränssnittet.

## 6. Erfarenheter från deployment

Under driftsättningen upptäckte jag att en applikation som fungerar lokalt inte automatiskt fungerar på samma sätt i en serverless-miljö.

Lokala bakgrundsprocesser kan exempelvis inte förväntas fortsätta köras permanent i Vercel.

Detta löstes för orderbekräftelser genom en persistent outbox, direkt behandling efter betalningsavstämning och schemalagda HTTP-anrop från Supabase.

Jag upptäckte också betydelsen av korrekt domänkonfiguration för autentisering. Genom att låta frontendens API-anrop gå genom webbshoppens egen domän kunde sessionerna fungera korrekt även efter externa redirects.

Arbetet visade dessutom vikten av att testa externa tjänster separat. Ett direkt Postman-anrop till Resend gjorde det möjligt att identifiera en ogiltig API-nyckel utan att ändra betalningslogiken eller skapa nya ordrar.

## Slutsats

Arbetet med Shopy Shop har gett mig större förståelse för hur externa system samverkar i en modern webbapplikation.

Den viktigaste erfarenheten är att en integration inte bara handlar om att skicka och ta emot data. Den måste även vara säker, validera information, hantera fel och fungera korrekt när samma händelse inträffar flera gånger.

Stripe-integrationen är ett tydligt exempel, eftersom en lyckad betalning måste påverka både orderstatus och lagersaldo på ett kontrollerat sätt.

E-postintegrationen visar dessutom varför mindre kritiska funktioner bör separeras från betalningshanteringen.

Projektet har också visat värdet av att bygga en backend som fungerar som ett gemensamt gränssnitt mellan frontend, databasen och externa tjänster.

På längre sikt vill jag vidareutveckla denna arkitektur till en återanvändbar e-handelsplattform där gemensamma funktioner kan användas i flera olika webbshoppar.

---

# Status inför inlämning

| Del                             | Status                                             |
| ------------------------------- | -------------------------------------------------- |
| Labb 1 – CSV/XML-import         | Implementerad                                      |
| Labb 2 – Algolia                | Implementerad                                      |
| Labb 3 – Stripe                 | Implementerad och verifierad i driftsatt testmiljö |
| Labb 4 – Supabase Storage       | Implementerad                                      |
| Labb 5 – Frakt                  | Serverbaserad mock implementerad                   |
| Google-autentisering            | Implementerad och verifierad                       |
| GitHub-autentisering            | Implementerad och verifierad                       |
| Kundkonton och orderhistorik    | Implementerade                                     |
| Checkout-återhämtning           | Implementerad                                      |
| Orderbekräftelse via Resend     | Implementerad och verifierad på processornivå      |
| Automatisk e-posthantering      | Implementerad och schemalagd                       |
| Deployment                      | Driftsatt och verifierad                           |
| Automatiserade backendtester    | 109 av 109 godkända                                |
| TypeScript och produktionsbygge | Godkända                                           |
| README och reflektion           | Uppdaterade                                        |

## Fortsatt utveckling

Projektets fortsatta utveckling omfattar:

1. Förbättrad design och användarupplevelse.
2. Mobilanpassning, tillgänglighet och prestanda.
3. Produktpersonalisering.
4. Riktiga produktionsintegrationer.
5. Kommersiell lansering.
6. Automatiserade tillverkningsflöden.
7. En modulär och återanvändbar e-handelsplattform.

Dessa funktioner ingår i den långsiktiga utvecklingsplanen och ska inte betraktas som färdigimplementerade.

## Författare

**Nahid Baninamrah**

Systemutvecklare – Medieinstitutet

## Utbildningsuppgifter

- Inlämningsuppgift 1 – Integrera shoppen med omvärlden.
- Inlämningsuppgift 2 – Konton och autentisering.

Ursprunglig inlämningsperiod: oktober 2026.

Senaste dokumentationsuppdatering: 12 december 2026.

**Deployad webbshop:** https://shopy-shop-gamma.vercel.app
