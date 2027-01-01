#!/usr/bin/env node
// ============================================================
// generate-traveler-v2.mjs
//
// Traveler course generator — Adventure v2 format.
//
// Emits ONE JSONB row per lesson under content_type='v2_lesson' with
// the shape consumed by <PreviewLessonRunner> (see
// src/lib/traveler-preview.ts for the type definition).
//
// Six lesson types, rotating so no two consecutive lessons share type:
//   sign · menu · audio_announcement · overheard · document · advertisement
//
// IMAGES — all photos come from real stock sources, never generated:
//   - Google Street View Static API for lessons set at a named Madrid
//     street / plaza / exterior landmark (Gran Vía, Puerta del Sol,
//     Plaza Mayor, El Retiro, Atocha, Barajas, taxi lesson exterior,
//     navigation/directions lessons, departures lesson).
//   - Unsplash Search API for every other image lesson. The query is
//     hand-tuned per lesson to match the exact scenario (airport
//     arrivals hall, metro sign, menu, pharmacy green cross, etc.).
//   - Audio lessons MAY carry a "context" photo (location backdrop
//     shown behind the audio player) but do not require one.
//
// After fetch, each image is downloaded and uploaded to the
// `traveler-images` Supabase Storage bucket so the URL stored on the
// row is permanent (Unsplash URLs are stable but the Supabase copy
// insulates us from search API changes).
//
// USAGE
//   node scripts/generate-traveler-v2.mjs [flags]
//
// FLAGS
//   --dry-run              default; hits Anthropic + image APIs but
//                          no DB writes and no Supabase Storage upload
//   --live                 write to Supabase; requires SUPABASE_SERVICE_ROLE_KEY
//   --skip-images          skip image lookup entirely (text content only)
//   --with-images          default; fetch Unsplash / Street View URLs
//   --city <name>          limit (default Madrid)
//   --lesson <N>           only order_index N
//   --lessons <a,b,c>      only these order_index values
//   --limit <N>            cap total lessons processed
//   --resume               skip lessons in progress log (default on)
//   --no-resume            regenerate all
//   --reset                wipe progress log
//   --sleep-ms <N>         pause between lessons (default 1500)
//   --preview-dir <path>   in dry-run, write each resolved image's bytes
//                          to <path>/L<N>.<ext> so you can inspect the
//                          rendered documents and Unsplash picks locally.
//   --verbose              print emitted JSON in dry-run
//
// REQUIRED ENV
//   NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY
//   ANTHROPIC_API_KEY
//   SUPABASE_SERVICE_ROLE_KEY   (only --live)
//   UNSPLASH_ACCESS_KEY         (any image lesson that is not Street View)
//   GOOGLE_MAPS_API_KEY         (any Street View lesson)
// ============================================================

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Lazy — Playwright is only required when at least one lesson in the
// run uses `source: "render"` or a `renderFallback`. Importing it at
// the top is fine; browser launch is deferred until first use.
import { chromium } from "playwright";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

// Load .env.local manually (this script is invoked with plain `node`,
// not `next dev`, so Next's env loader isn't in play).
{
  const envPath = resolve(ROOT, ".env.local");
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
    }
  }
}

// ============================================================
// Constants
// ============================================================

const MODEL = "claude-sonnet-4-6";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const PROGRESS_PATH = resolve(__dirname, ".traveler-content-progress.json");
const STORAGE_BUCKET = "traveler-images";

// ============================================================
// Madrid 50-lesson plan.
//
// Each entry carries the lesson type + a precise image-source spec:
//   - streetview: real Madrid coordinates for Google Street View Static
//   - unsplash:   search query + a plain-English description of what
//                 the fetched photo depicts, so Claude can write vocab
//                 that matches the image
//   - audio:      no primary image (audio lessons). May optionally carry
//                 a `backdrop` Street View clip for ambience (e.g. the
//                 taxi lesson shows the Barajas exterior).
//
// `visibleText` lists the specific Spanish words/phrases Claude MUST
// teach — these are the words a traveler would literally see in that
// kind of image. Claude's prompt gets this verbatim so the lesson
// content aligns with the image.
// ============================================================

const MADRID_LESSON_PLAN = {
  1:  { type: "sign", image: { source: "unsplash", query: "airport arrivals hall sign terminal international spain", description: "The arrivals hall at Madrid-Barajas Airport Terminal 4, with overhead directional signs pointing travelers to passport control, baggage claim, and the exit.", visibleText: ["LLEGADAS", "LLEGADAS INTERNACIONALES", "CONTROL DE PASAPORTES", "RECOGIDA DE EQUIPAJES", "SALIDA"] } },
  2:  { type: "document", image: { source: "render", template: "boarding_pass", description: "A rendered paper airline boarding pass (Spanish-only) with passenger name, flight number, origin/destination, boarding gate, seat, and boarding time printed on it.", visibleText: ["EMBARQUE", "PUERTA", "ASIENTO", "NOMBRE", "DESTINO", "ORIGEN", "VUELO", "FECHA"] } },
  3:  { type: "overheard", image: { source: "unsplash", query: "madrid taxi stand airport white red cab Spain curb", description: "The curbside taxi rank outside Madrid-Barajas Airport Terminal 4, with the distinctive white-and-red Madrid taxis queueing by the curb and passengers heading to the vehicles with luggage.", visibleText: ["TAXI", "PARADA"] } },
  4:  { type: "document", image: { source: "unsplash", query: "hotel check in form registration paper reception", description: "A paper hotel registration card (ficha de policía) partially filled in with the guest's name, passport number, nationality, dates of stay, and signature line.", visibleText: ["NOMBRE", "APELLIDOS", "PASAPORTE", "NACIONALIDAD", "FECHA DE ENTRADA", "FECHA DE SALIDA", "FIRMA"] } },
  5:  { type: "advertisement", image: { source: "unsplash", query: "hotel brochure spa rooftop luxury room service card", description: "A tabletop in-room hotel brochure card advertising the rooftop spa and mini-bar, with prices in euros and opening hours.", visibleText: ["SPA", "TERRAZA", "MINIBAR", "HORARIO", "ABIERTO", "DESDE", "€", "RESERVAR"] } },
  6:  { type: "sign", image: { source: "unsplash", query: "madrid metro station entrance sign line directions", description: "A Madrid Metro wayfinding sign for Sol station showing Lines 1, 2, and 3 with correspondencia (transfer) arrows and the SALIDA exit arrow.", visibleText: ["METRO", "SOL", "LÍNEA 1", "LÍNEA 2", "LÍNEA 3", "CORRESPONDENCIA", "SALIDA", "ANDÉN", "DIRECCIÓN"] } },
  7:  { type: "advertisement", image: { source: "streetview", lat: 40.4200, lng: -3.7025, heading: 90, pitch: 10, description: "A view down Gran Vía in Madrid, Spain's famous theatre street — tall belle-époque buildings covered in illuminated billboards for musicals and shows.", visibleText: ["GRAN VÍA", "ENTRADAS", "FUNCIÓN", "ESTRENO", "TAQUILLA", "ESCENARIO"] } },
  8:  { type: "overheard", image: { source: "streetview", lat: 40.4229, lng: -3.7014, heading: 180, pitch: 5, description: "A view of Calle Fuencarral in Malasaña, Madrid — a bustling pedestrian shopping street a tourist might walk down while asking a stranger for directions.", visibleText: ["CALLE", "FUENCARRAL", "A LA DERECHA", "A LA IZQUIERDA", "TODO RECTO", "ESQUINA"] } },
  9:  { type: "document", image: { source: "unsplash", query: "madrid metro transport card ticket pass euro", description: "A Madrid Abono Turístico transport card with its paper sleeve showing zones, number of days of validity, and price in euros.", visibleText: ["ABONO TURÍSTICO", "ZONA", "DÍAS", "VALIDEZ", "PRECIO", "ADULTO", "INFANTIL"] } },
  10: { type: "audio_announcement", image: null },
  11: { type: "menu", image: { source: "unsplash", query: "spanish cafe breakfast chalkboard menu tostada coffee", description: "A chalkboard breakfast menu at a Madrid café listing tostadas, café con leche, zumo de naranja, and the daily desayuno combo with prices.", visibleText: ["DESAYUNO", "TOSTADA", "CAFÉ CON LECHE", "CAFÉ SOLO", "ZUMO", "NARANJA", "€"] } },
  12: { type: "overheard", image: { source: "unsplash", query: "spanish food market stall vendor", description: "A view inside Mercado de San Miguel in Madrid showing the fishmonger's stall with vendors calling out prices and fresh seafood on ice.", visibleText: ["MERCADO", "PESCADERÍA", "KILO", "FRESCO", "GAMBAS", "PULPO", "BOQUERONES"] } },
  13: { type: "menu", image: { source: "render", template: "menu_del_dia", description: "A rendered paper menú del día (Spanish-only) listing primeros, segundos, postres, and 'pan y bebida incluidos' at a fixed price.", visibleText: ["MENÚ DEL DÍA", "ENTRANTES", "PRIMERO", "SEGUNDO", "POSTRE", "PAN Y BEBIDA", "IVA INCLUIDO", "€"] } },
  14: { type: "overheard", image: { source: "unsplash", query: "madrid tapas bar interior counter beer caña spanish", description: "The crowded counter of a Malasaña tapas bar in Madrid — a bartender pouring a caña (small draft beer) and plates of tapas lined up on the bar.", visibleText: ["CAÑA", "TAPA", "RACIÓN", "LA CUENTA", "POR FAVOR", "GRACIAS"] } },
  15: { type: "menu", image: { source: "unsplash", query: "chocolate con churros menu spanish madrid cafe", description: "An interior tiled menu at Chocolatería San Ginés in Madrid listing chocolate con churros, porras, chocolate a la taza, and prices in euros.", visibleText: ["CHOCOLATE", "CHURROS", "PORRAS", "A LA TAZA", "DESDE", "RACIÓN", "€"] } },
  16: { type: "sign", image: { source: "streetview", lat: 40.4203, lng: -3.7050, heading: 220, pitch: 5, description: "A view of Gran Vía in Madrid with a Zara storefront visible, large REBAJAS (sale) signs with percentages in the window.", visibleText: ["REBAJAS", "DESCUENTO", "HASTA", "%", "LIQUIDACIÓN", "ÚLTIMAS UNIDADES"] } },
  17: { type: "document", image: { source: "unsplash", query: "pharmacy prescription receipt medication paper spanish", description: "A Spanish pharmacy prescription receipt (receta médica) listing medication name, dosage, patient name, and date.", visibleText: ["RECETA", "MEDICAMENTO", "DOSIS", "COMPRIMIDOS", "AL DÍA", "FARMACIA", "CADUCIDAD"] } },
  18: { type: "advertisement", image: { source: "streetview", lat: 40.4154, lng: -3.7074, heading: 90, pitch: 0, description: "Plaza Mayor in Madrid — the arcaded central square with souvenir shops along the arcades, flamenco fans and magnets visible in shop windows.", visibleText: ["PLAZA MAYOR", "SOUVENIRS", "RECUERDOS", "FLAMENCO", "ABANICOS", "DESDE", "€"] } },
  19: { type: "overheard", image: { source: "unsplash", query: "madrid rastro flea market vintage clothes stall sunday", description: "A stall at El Rastro Sunday flea market in Madrid with vintage jackets hanging and a vendor behind the counter — the scene of a classic Spanish haggling exchange.", visibleText: ["RASTRO", "¿CUÁNTO ES?", "DESCUENTO", "REGATEAR", "BARATO", "CARO", "TE LO DEJO EN"] } },
  20: { type: "document", image: { source: "unsplash", query: "department store return receipt barcode spanish", description: "A paper return slip from El Corte Inglés in Madrid with the item barcode, article numbers, date, and refund amount.", visibleText: ["DEVOLUCIÓN", "ARTÍCULO", "IMPORTE", "FECHA", "TICKET", "CÓDIGO DE BARRAS"] } },
  21: { type: "sign", image: { source: "unsplash", query: "madrid prado museum ticket entrance sign price", description: "The ticket-window information sign at Museo del Prado in Madrid listing entry prices in euros, opening hours, and the free-admission time slot.", visibleText: ["MUSEO DEL PRADO", "ENTRADA", "GENERAL", "REDUCIDA", "GRATUITA", "HORARIO", "LUNES A DOMINGO"] } },
  22: { type: "audio_announcement", image: null },
  23: { type: "sign", image: { source: "unsplash", query: "madrid reina sofia museum sign guernica picasso interpretive", description: "An interpretive wall sign next to Picasso's Guernica at Museo Reina Sofía in Madrid, with the painting's title, year, dimensions, and a short explanatory paragraph.", visibleText: ["GUERNICA", "PABLO PICASSO", "ÓLEO SOBRE LIENZO", "COLECCIÓN", "SALA", "NO TOCAR"] } },
  24: { type: "audio_announcement", image: null },
  25: { type: "advertisement", image: { source: "streetview", lat: 40.4153, lng: -3.6844, heading: 90, pitch: 0, description: "The entrance to El Retiro Park in Madrid near the lake, where visitors rent rowboats — the kiosk and the Monument to Alfonso XII visible across the water.", visibleText: ["EL RETIRO", "BARCAS", "ALQUILER", "MEDIA HORA", "POR PERSONA", "FIANZA", "€"] } },
  26: { type: "sign", image: { source: "unsplash", query: "spanish supermarket aisle sign mercadona grocery", description: "The aisle-marker signs inside a Mercadona supermarket in Madrid listing panadería, congelados, bebidas, and lácteos with arrow directions.", visibleText: ["PANADERÍA", "CONGELADOS", "BEBIDAS", "LÁCTEOS", "CARNICERÍA", "FRUTERÍA", "CAJA"] } },
  27: { type: "document", image: { source: "unsplash", query: "post office spanish parcel shipping form correos envelope", description: "A Correos parcel-sending form (impreso de envío) partially filled in with sender, recipient, weight, destination country, and declared value.", visibleText: ["CORREOS", "REMITENTE", "DESTINATARIO", "PESO", "DESTINO", "VALOR DECLARADO", "ORDINARIO", "CERTIFICADO"] } },
  28: { type: "sign", image: { source: "unsplash", query: "atm bank spanish screen cash withdrawal menu", description: "The touchscreen of a BBVA ATM in Madrid showing the Spanish-language language selection and cash-withdrawal menu with amount options.", visibleText: ["IDIOMA", "RETIRAR EFECTIVO", "SALDO", "IMPORTE", "CONTINUAR", "CANCELAR", "INTRODUZCA SU PIN"] } },
  29: { type: "document", image: { source: "unsplash", query: "laundromat printed ticket spanish self service receipt", description: "A printed self-service laundromat ticket from a Chamberí lavandería with machine number, cycle, estimated end time, and price.", visibleText: ["LAVANDERÍA", "MÁQUINA", "LAVADO", "SECADO", "FINALIZA", "IMPORTE", "€"] } },
  30: { type: "advertisement", image: { source: "unsplash", query: "gimnasio Madrid", fallbackQueries: ["gym Spain", "fitness center interior barbells weights"], description: "The interior of a gimnasio (gym) — rows of weights, machines, exercise equipment, a reception counter, or a gym-membership flyer. Must actually SHOW gym/fitness equipment or a gym interior; a Madrid street scene or landmark is NOT acceptable here. If no interior shot is available, a gym-membership flyer or storefront with visible fitness-class vocabulary is acceptable.", visibleText: ["GIMNASIO", "CUOTA", "CLASES", "YOGA", "SPINNING"] } },
  31: { type: "overheard", image: { source: "unsplash", query: "madrid malasaña bar interior friends drinks evening", description: "The crowded interior of a Malasaña bar in Madrid at night where two Madrileños in their 20s are chatting with a stranger over drinks.", visibleText: ["¿TE APETECE?", "RONDA", "INVITO YO", "CHAMPÚ", "SALUD"] } },
  32: { type: "audio_announcement", image: null },
  33: { type: "overheard", image: null },
  34: { type: "menu", image: { source: "unsplash", query: "la latina madrid tapas chalkboard menu specials", description: "A chalkboard tapas menu at a restaurant in La Latina, Madrid, listing the day's specials — croquetas, tortilla, patatas bravas — with prices.", visibleText: ["ESPECIALIDADES DEL DÍA", "CROQUETAS", "TORTILLA", "PATATAS BRAVAS", "RACIÓN", "MEDIA RACIÓN", "€"] } },
  35: { type: "overheard", image: { source: "unsplash", query: "madrid mercado cebada market vendor customer dispute order", description: "A vendor and customer at Mercado de la Cebada in Madrid trying to sort out a mistaken order at the vegetable stall.", visibleText: ["PERDONE", "NO ES LO QUE PEDÍ", "SE HA EQUIVOCADO", "LO SIENTO", "¿ME CAMBIA?"] } },
  36: { type: "menu", image: { source: "unsplash", query: "spanish sherry list wine bar fino manzanilla chalkboard", description: "The vertical chalkboard sherry list at La Venencia in La Latina, Madrid, listing fino, manzanilla, oloroso, amontillado, and palo cortado with prices per copa.", visibleText: ["FINO", "MANZANILLA", "OLOROSO", "AMONTILLADO", "PALO CORTADO", "COPA", "€"] } },
  37: { type: "advertisement", image: { source: "unsplash", query: "spanish nightclub flyer poster neon dj dance", description: "A Pachá Madrid nightclub flyer for the weekend's DJ line-up — neon type on a dark background with dates and door times.", visibleText: ["PACHÁ MADRID", "DJ", "VIERNES", "SÁBADO", "APERTURA", "ENTRADA", "LISTA"] } },
  38: { type: "sign", image: { source: "unsplash", query: "flamenco venue sign madrid exterior theatre spanish", description: "The exterior venue sign at Corral de la Morería, Madrid, advertising the evening flamenco cuadro — artists' names, show time, and ticket price.", visibleText: ["FLAMENCO", "CUADRO", "ARTISTAS", "FUNCIÓN", "RESERVA", "ENTRADA"] } },
  39: { type: "audio_announcement", image: null },
  40: { type: "sign", image: { source: "streetview", lat: 40.4196, lng: -3.7064, heading: 0, pitch: 15, renderFallback: { template: "cinema_board" }, description: "The illuminated Cines Callao marquee at Plaza del Callao in Madrid showing movie titles, screening times, and ticket prices in Spanish. If Street View does not frame the marquee, fall back to a rendered showtimes board.", visibleText: ["CINE", "SESIÓN", "ENTRADA", "SALA", "TAQUILLA", "V.O.S.E.", "APTA PARA TODOS LOS PÚBLICOS"] } },
  41: { type: "document", image: { source: "unsplash", query: "handwritten form paperwork pen desk", description: "A Metro Madrid lost-and-found (objetos perdidos) claim form filled in with the description of a lost wallet, date, line and station.", visibleText: ["OBJETOS PERDIDOS", "DESCRIPCIÓN", "FECHA DE PÉRDIDA", "LÍNEA", "ESTACIÓN", "DATOS PERSONALES"] } },
  42: { type: "overheard", image: { source: "unsplash", query: "spanish doctor patient clinic consultation office", description: "A general-practice doctor at a Chueca Centro de Salud in Madrid speaking to a foreign patient across a desk.", visibleText: ["¿QUÉ LE OCURRE?", "ME DUELE", "DESDE CUÁNDO", "RECETA", "FIEBRE", "CABEZA", "GARGANTA"] } },
  43: { type: "document", image: { source: "unsplash", query: "spanish police report form denuncia theft paper", description: "A Policía Nacional denuncia form in Madrid, partially completed in Spanish, for a stolen wallet with description, time, and place of the incident.", visibleText: ["DENUNCIA", "ROBO", "HURTO", "LUGAR DE LOS HECHOS", "FECHA", "DESCRIPCIÓN DE LO SUSTRAÍDO", "DNI/PASAPORTE"] } },
  44: { type: "sign", image: { source: "unsplash", query: "spanish phone store service ticket queue number sign", description: "The in-store service signage at Vodafone Gran Vía in Madrid — a 'Pídelo aquí' numbered-ticket dispenser with the current turno (turn) displayed.", visibleText: ["PÍDELO AQUÍ", "TURNO", "ESPERE SU TURNO", "ATENCIÓN AL CLIENTE", "CAJA"] } },
  45: { type: "document", image: { source: "unsplash", query: "bus stop schedule timetable printed", description: "An EMT Madrid night-bus (búho) printed timetable stuck to a Sol bus stop, listing route N1, intermediate stops, and arrival times.", visibleText: ["EMT", "BÚHO", "LÍNEA N1", "PARADA", "SALIDA", "LLEGADA", "FRECUENCIA", "LABORABLES", "FESTIVOS"] } },
  46: { type: "audio_announcement", image: null },
  47: { type: "overheard", image: null },
  48: { type: "sign", image: { source: "unsplash", query: "Madrid Barajas airport terminal departures sign check-in Spain", description: "The departures hall at Madrid-Barajas Airport Terminal 4 with overhead signage directing travelers to check-in counters, security, and boarding gates. Catalan-free Castilian Spanish signage throughout.", visibleText: ["SALIDAS", "FACTURACIÓN", "EMBARQUE", "SEGURIDAD", "PUERTA", "T4"] } },
  49: { type: "advertisement", image: { source: "unsplash", query: "duty free airport perfume jamon display sign price promotion", description: "A duty-free promotional display at Barajas Terminal 4 for perfume and jamón ibérico, with 'Duty Free' and 'Promoción' signage and prices in euros.", visibleText: ["DUTY FREE", "PROMOCIÓN", "AHORRE", "DESDE", "PERFUMERÍA", "JAMÓN IBÉRICO", "€"] } },
  50: { type: "audio_announcement", image: null },
};

// ============================================================
// Recurring Madrid characters (context for overheard scripts)
// ============================================================

const MADRID_CHARACTERS = {
  Carlos: { role: "middle-aged Madrid taxi driver from Chueca; Real Madrid fan; warm, chatty, thick Madrileño accent", gender: "male", firstAppearance: 3 },
  Maria:  { role: "hotel receptionist in her 30s at your Chueca hotel; professional and warm", gender: "female", firstAppearance: 4 },
  Ana:    { role: "art history student in her 20s from Malasaña; becomes your local friend late in the trip; curious, patient", gender: "female", firstAppearance: 33 },
};

// ============================================================
// Barcelona 50-lesson plan
//
// Barcelona is officially bilingual — Catalan (català) is the civic,
// transit, and signage default; Castilian Spanish (castellà/español)
// is the spoken commerce language. The generator must teach BOTH on
// the same image where both appear, labeling each word with its
// language, and keep the Castilian spoken dialogue in overheard
// lessons unless the scene is explicitly Catalan-only (football chant,
// Catalan TV, etc.).
//
// Recurring characters:
//   - Jordi: Barcelona taxi driver, early-30s, from Gràcia; Barça fan;
//            casual, switches between Catalan and Castilian naturally.
//   - Núria: Barri Gòtic landlady running your Airbnb near Plaça Reial;
//            late 40s, warm, speaks mostly Catalan with you until you
//            ask her to switch.
//   - Marc:  Barceloneta waiter, 20s, bilingual, friendly with tourists.
// ============================================================

const BARCELONA_CHARACTERS = {
  Jordi: { role: "Barcelona taxi driver from Gràcia, early 30s; Barça fan; switches between Catalan and Castilian casually; warm, direct", gender: "male", firstAppearance: 3 },
  Nuria: { role: "Barri Gòtic Airbnb landlady late 40s; speaks mostly Catalan with you until asked to switch; patient and welcoming", gender: "female", firstAppearance: 4 },
  Marc:  { role: "Barceloneta seaside bar waiter in his 20s, bilingual, chatty with tourists", gender: "male", firstAppearance: 14 },
};

const BARCELONA_LESSON_PLAN = {
  1:  { type: "sign", image: { source: "unsplash", query: "barcelona el prat airport arrivals terminal sign", description: "The arrivals hall at Barcelona-El Prat Airport Terminal 1, with bilingual Catalan/Castilian signage directing travelers to passport control, baggage claim, and the exit. Note: Catalan ‘Sortida’ for Exit and ‘Arribades’ for Arrivals appear ABOVE the Castilian equivalents.", visibleText: ["ARRIBADES", "LLEGADAS", "CONTROL DE PASSAPORTS", "CONTROL DE PASAPORTES", "RECOLLIDA D'EQUIPATGES", "RECOGIDA DE EQUIPAJES", "SORTIDA", "SALIDA"] } },
  2:  { type: "document", image: { source: "unsplash", query: "vueling boarding pass airline ticket", description: "A Vueling boarding pass for a flight into Barcelona-El Prat with passenger name, flight number, boarding gate, seat, and boarding time printed on it.", visibleText: ["EMBARCAMENT", "EMBARQUE", "PORTA", "PUERTA", "SEIENT", "ASIENTO", "NOM", "NOMBRE", "DESTÍ", "DESTINO", "VOL", "VUELO"] } },
  3:  { type: "overheard", image: { source: "streetview", lat: 41.3011, lng: 2.0812, heading: 70, pitch: 5, description: "The taxi rank at Barcelona-El Prat Airport Terminal 1 — yellow-and-black Barcelona taxis queueing by the curb.", visibleText: ["TAXI", "PARADA DE TAXIS"] } },
  4:  { type: "document", image: { source: "unsplash", query: "barcelona apartment keys house address guestbook welcome note", description: "A hand-written welcome note on the kitchen counter of a Barri Gòtic Airbnb apartment: Wi-Fi password, landlady's phone, and the nearest metro station, written in Catalan with Castilian translation underneath.", visibleText: ["BENVINGUTS", "BIENVENIDOS", "WIFI", "CONTRASENYA", "CONTRASEÑA", "TELÈFON", "TELÉFONO", "METRO JAUME I"] } },
  5:  { type: "advertisement", image: { source: "unsplash", query: "barcelona rooftop terrace hotel bar skyline card", description: "A tabletop card at your Barri Gòtic Airbnb advertising the rooftop terrace bar run by the neighbors — opening hours and tapas prices in euros.", visibleText: ["TERRASSA", "TERRAZA", "OBERT", "ABIERTO", "TANCAT", "CERRADO", "HORARI", "HORARIO", "€"] } },
  6:  { type: "sign", image: { source: "streetview", lat: 41.3870, lng: 2.1700, heading: 200, pitch: 10, description: "The entrance to Catalunya Metro station in Plaça Catalunya — a red diamond-shaped ‘M’ sign with directional arrows into the station and the bilingual ‘Sortida’/‘Salida’ exit marker beside it.", visibleText: ["METRO", "L1", "L3", "SORTIDA", "SALIDA", "ANDANA", "ANDÉN", "CORRESPONDÈNCIA", "CORRESPONDENCIA"] } },
  7:  { type: "advertisement", image: { source: "unsplash", query: "La Rambla Barcelona Spain pedestrian boulevard sign storefront", description: "A view down La Rambla in Barcelona showing the tree-lined pedestrian boulevard with storefronts, hotel banners, kiosks, and bilingual Catalan/Castilian signage visible on the buildings on either side.", visibleText: ["LA RAMBLA", "HOTEL", "BAR", "OBERT", "ABIERTO", "ENTRADA", "SOUVENIRS"] } },
  8:  { type: "overheard", image: { source: "streetview", lat: 41.3828, lng: 2.1770, heading: 100, pitch: 5, description: "A narrow medieval street in the Barri Gòtic near the Cathedral — a tourist asks a local pedestrian for directions to Plaça del Pi.", visibleText: ["CARRER", "CALLE", "PLAÇA", "PLAZA", "A LA DRETA", "A LA DERECHA", "A L'ESQUERRA", "A LA IZQUIERDA", "TOT RECTE", "TODO RECTO"] } },
  9:  { type: "document", image: { source: "unsplash", query: "barcelona tmb metro card hola bcn transport ticket", description: "A Hola BCN! transport card and its paper sleeve showing days of validity, zones covered, and price in euros.", visibleText: ["HOLA BCN!", "TARGETA DE TRANSPORT", "TARJETA DE TRANSPORTE", "DIES", "DÍAS", "ZONA 1", "ADULT", "ADULTO"] } },
  10: { type: "audio_announcement", image: null },
  11: { type: "menu", image: { source: "unsplash", query: "barcelona cafe granja chocolate xocolata breakfast menu chalkboard", description: "A granja xocolateria chalkboard menu near Plaça del Pi listing xocolata amb melindros, suís, granja cafè, croissants — in Catalan with Castilian underneath.", visibleText: ["XOCOLATA", "CHOCOLATE", "MELINDROS", "SUÍS", "CROISSANT", "GRANJA", "ESMORZAR", "DESAYUNO", "€"] } },
  12: { type: "overheard", image: { source: "unsplash", query: "la boqueria barcelona market stall fish ham fruit vendor", description: "The interior of La Boqueria market on La Rambla — a fishmonger calling out prices to shoppers, with iced display counters full of gambas, pulpo, and bacallà (salt cod).", visibleText: ["LA BOQUERIA", "PEIX", "PESCADO", "KILO", "GAMBES", "GAMBAS", "BACALLÀ", "BACALAO", "PRESSUPOST", "FRESH"] } },
  13: { type: "menu", image: { source: "unsplash", query: "barcelona restaurant menu del dia tapas board paper", description: "A printed paper menú del dia from a Barri Gòtic restaurant listing primers, segons, postres, and pa i beguda inclosos at a fixed price.", visibleText: ["MENÚ DEL DIA", "MENÚ DEL DÍA", "PRIMERS", "PRIMEROS", "SEGONS", "SEGUNDOS", "POSTRES", "PA I BEGUDA", "PAN Y BEBIDA", "IVA INCLÒS", "IVA INCLUIDO"] } },
  14: { type: "overheard", image: { source: "unsplash", query: "barcelona tapas bar counter beer caña vermut vermouth interior", description: "The crowded counter of a Barri Gòtic tapas bar — a waiter pouring a vermut (vermouth on the rocks with orange) and plates of bombes and pa amb tomàquet lined up on the bar.", visibleText: ["VERMUT", "CANYA", "CAÑA", "BOMBA", "PA AMB TOMÀQUET", "RACIÓ", "RACIÓN", "GRÀCIES", "GRACIAS"] } },
  15: { type: "menu", image: { source: "unsplash", query: "spanish restaurant seafood paella menu board catalan barcelona", description: "A chalkboard seafood menu at a Barceloneta beach restaurant listing arròs negre, fideuà, paella de marisc, and the day's catch with prices in euros.", visibleText: ["ARRÒS", "ARROZ", "NEGRE", "NEGRO", "FIDEUÀ", "PAELLA", "MARISC", "MARISCO", "SUQUET", "€"] } },
  16: { type: "sign", image: { source: "streetview", lat: 41.3918, lng: 2.1649, heading: 90, pitch: 5, description: "A corner of Passeig de Gràcia near Casa Batlló — luxury boutique windows with large REBAIXES / REBAJAS sale signs and percentages shown in both Catalan and Castilian.", visibleText: ["REBAIXES", "REBAJAS", "DESCOMPTE", "DESCUENTO", "FINS A", "HASTA", "%", "ÚLTIMES UNITATS", "ÚLTIMAS UNIDADES"] } },
  17: { type: "document", image: { source: "unsplash", query: "pharmacy prescription receipt medication paper spanish green cross", description: "A Barcelona pharmacy receipt (recepta mèdica / receta médica) showing a bilingual label with medication, dosage, patient name, and the characteristic green neon cross of the Farmàcia.", visibleText: ["FARMÀCIA", "FARMACIA", "RECEPTA", "RECETA", "MEDICAMENT", "MEDICAMENTO", "DOSI", "DOSIS", "CADUCITAT", "CADUCIDAD"] } },
  18: { type: "advertisement", image: { source: "streetview", lat: 41.4036, lng: 2.1744, heading: 180, pitch: 20, description: "The exterior of Antoni Gaudí's Sagrada Família basilica from the Nativity Façade side — ticket kiosks in the foreground with multi-language signage (Catalan, Castilian, English).", visibleText: ["SAGRADA FAMÍLIA", "ENTRADES", "ENTRADAS", "AUDIOGUIA", "AUDIOGUÍA", "VISITA", "GRÀCIES", "GRACIAS", "€"] } },
  19: { type: "overheard", image: { source: "unsplash", query: "flea market vintage antiques encants barcelona stall negotiation", description: "A stall at Els Encants de Bellcaire flea market in Barcelona — the shopper and the vendor haggling over a vintage leather jacket.", visibleText: ["ELS ENCANTS", "QUANT COSTA?", "¿CUÁNTO CUESTA?", "REBAIXA", "REBAJA", "BARAT", "BARATO", "CAR", "CARO"] } },
  20: { type: "document", image: { source: "unsplash", query: "El Corte Inglés store Barcelona shopping bag department store exterior", description: "The exterior of an El Corte Inglés department store in Barcelona — the iconic green-logo building at Plaça Catalunya or Portal de l'Àngel with shoppers carrying the store's signature bags. Lesson teaches the Catalan/Castilian vocabulary for returning items at customer service inside: 'Devolució'/'Devolución', 'Article'/'Artículo', etc. Any visible store signage or shopping-context text counts.", visibleText: ["EL CORTE INGLÉS", "ATENCIÓ AL CLIENT", "ATENCIÓN AL CLIENTE", "DEVOLUCIÓ", "DEVOLUCIÓN", "ARTÍCULO", "TIQUET", "TICKET"] } },
  21: { type: "sign", image: { source: "unsplash", query: "barcelona museum ticket sign picasso mnac entrance price", description: "The ticket-office sign at the Museu Picasso in Barri Gòtic listing entry prices in euros, opening hours, and the free-admission time slot — label pairs in Catalan and Castilian.", visibleText: ["MUSEU PICASSO", "MUSEO PICASSO", "ENTRADA", "GENERAL", "REDUÏDA", "REDUCIDA", "GRATUÏTA", "GRATUITA", "HORARI", "HORARIO"] } },
  22: { type: "audio_announcement", image: null },
  23: { type: "sign", image: { source: "unsplash", query: "barcelona park guell gaudi mosaic bench sign interpretive", description: "An interpretive sign near the dragon mosaic at Park Güell explaining Gaudí's trencadís ceramic technique — a short paragraph in Catalan with a Castilian translation beneath.", visibleText: ["PARK GÜELL", "ANTONI GAUDÍ", "TRENCADÍS", "CERÀMICA", "CERÁMICA", "NO TOCAR", "SORTIDA", "SALIDA"] } },
  24: { type: "audio_announcement", image: null },
  25: { type: "advertisement", image: { source: "streetview", lat: 41.3755, lng: 2.1901, heading: 90, pitch: 0, description: "Barceloneta beach — the seaside promenade with golden sand, swimmers in the Mediterranean, and chiringuito beach bars with umbrellas. A sign advertises hourly beach-chair rental and paddleboard lessons.", visibleText: ["BARCELONETA", "PLATJA", "PLAYA", "LLOGUER", "ALQUILER", "HORA", "PADDLE SURF", "GANDULES", "TUMBONAS"] } },
  26: { type: "sign", image: { source: "unsplash", query: "barcelona supermarket aisle sign condis bonpreu catalonian grocery", description: "The aisle markers inside a Barcelona Bonpreu supermarket listing bakery, frozen, drinks, dairy — all signage in Catalan with Castilian printed smaller underneath.", visibleText: ["FORN", "PANADERÍA", "CONGELATS", "CONGELADOS", "BEGUDES", "BEBIDAS", "LÀCTICS", "LÁCTEOS", "CARNISSERIA", "CARNICERÍA", "CAIXA", "CAJA"] } },
  27: { type: "document", image: { source: "unsplash", query: "correos post office parcel shipping form spain paper", description: "A Correos parcel-shipping form at the Barcelona Via Laietana post office, half filled in with sender, recipient, weight, destination, and declared value.", visibleText: ["CORREUS", "CORREOS", "REMITENT", "REMITENTE", "DESTINATARI", "DESTINATARIO", "PES", "PESO", "ORDINARI", "ORDINARIO", "CERTIFICAT", "CERTIFICADO"] } },
  28: { type: "sign", image: { source: "unsplash", query: "caixabank atm barcelona cash withdrawal screen bilingual", description: "The touchscreen of a CaixaBank ATM in Barcelona showing the language selection and cash-withdrawal menu with amount options in Catalan.", visibleText: ["IDIOMA", "RETIRAR EFECTIU", "RETIRAR EFECTIVO", "SALDO", "IMPORT", "IMPORTE", "CONTINUAR", "CANCEL·LAR", "CANCELAR", "INTRODUÏU EL PIN", "INTRODUZCA EL PIN"] } },
  29: { type: "document", image: { source: "unsplash", query: "laundromat self service ticket printed receipt bilingual", description: "A printed self-service laundromat ticket from a Gràcia bugaderia with machine number, cycle, estimated end time, and price.", visibleText: ["BUGADERIA", "LAVANDERÍA", "MÀQUINA", "MÁQUINA", "RENTAT", "LAVADO", "ASSECAT", "SECADO", "FINALITZA", "FINALIZA", "IMPORT", "IMPORTE", "€"] } },
  30: { type: "advertisement", image: { source: "unsplash", query: "spanish gym fitness poster barcelona membership classes flyer", description: "A printed gym membership flyer for a Gràcia gimnàs with monthly plans, included classes (ioga, spinning), and a sign-up CTA — printed bilingually.", visibleText: ["GIMNÀS", "GIMNASIO", "MATRÍCULA GRATUÏTA", "MATRÍCULA GRATIS", "QUOTA MENSUAL", "CUOTA MENSUAL", "CLASSES INCLOSES", "CLASES INCLUIDAS", "IOGA", "YOGA", "APUNTA'T", "APÚNTATE"] } },
  31: { type: "overheard", image: { source: "unsplash", query: "barcelona bar interior friends drinks evening gracia", description: "The crowded interior of a Gràcia neighborhood bar at night — two Barcelonins in their 20s are chatting with a tourist over drinks and inviting them to the next round.", visibleText: ["T'AGRADA?", "¿TE APETECE?", "RONDA", "CONVIDO JO", "INVITO YO", "SALUT", "SALUD"] } },
  32: { type: "audio_announcement", image: null },
  33: { type: "overheard", image: null },
  34: { type: "menu", image: { source: "unsplash", query: "barri gotic barcelona tapas chalkboard menu specials", description: "A chalkboard tapas menu at a Barri Gòtic restaurant listing the day's specials — bombes, truita de patates, patates braves, esqueixada — with prices in Catalan.", visibleText: ["PLATS DEL DIA", "ESPECIALIDADES DEL DÍA", "BOMBES", "TRUITA DE PATATES", "TORTILLA DE PATATAS", "PATATES BRAVES", "PATATAS BRAVAS", "ESQUEIXADA", "RACIÓ", "RACIÓN", "€"] } },
  35: { type: "overheard", image: { source: "unsplash", query: "barcelona mercat fruit vendor customer dispute mistake catalan", description: "A vendor and customer at the Mercat de Santa Caterina in Barcelona trying to sort out a mistaken order at the produce stall.", visibleText: ["PERDONI", "PERDONE", "NO ÉS EL QUE VAIG DEMANAR", "NO ES LO QUE PEDÍ", "S'HA EQUIVOCAT", "SE HA EQUIVOCADO", "DISCULPI", "DISCULPE"] } },
  36: { type: "menu", image: { source: "unsplash", query: "catalan cava wine bar menu barcelona chalkboard list", description: "The chalkboard cava and vermut list at a Barri Gòtic wine bar listing brut, brut nature, reserva, gran reserva, and house vermouth with prices per copa.", visibleText: ["CAVA", "BRUT", "BRUT NATURE", "RESERVA", "GRAN RESERVA", "VERMUT CASOLÀ", "VERMUT CASA", "COPA", "AMPOLLA", "BOTELLA", "€"] } },
  37: { type: "advertisement", image: { source: "unsplash", query: "spanish nightclub flyer razzmatazz barcelona neon dj poster", description: "A Razzmatazz / Opium Barcelona nightclub flyer for the weekend's DJ line-up — neon type on a dark background with dates, rooms, and door times.", visibleText: ["RAZZMATAZZ", "DJ", "DIVENDRES", "VIERNES", "DISSABTE", "SÁBADO", "OBERTURA", "APERTURA", "ENTRADA", "LLISTA", "LISTA"] } },
  38: { type: "sign", image: { source: "unsplash", query: "flamenco venue sign tablao cordobes barcelona exterior", description: "The exterior venue sign at Tablao Cordobés on La Rambla — Catalan/Castilian labels for the evening flamenco show, artist names, and ticket price.", visibleText: ["TABLAO", "FLAMENC", "FLAMENCO", "ESPECTACLE", "ESPECTÁCULO", "ARTISTES", "ARTISTAS", "FUNCIÓ", "FUNCIÓN", "RESERVA"] } },
  39: { type: "audio_announcement", image: null },
  40: { type: "sign", image: { source: "unsplash", query: "cinema marquee movie theater sign night cines verdi gracia barcelona", description: "The marquee at Cines Verdi in Gràcia showing three film titles in version original subtitled, screening times, and ticket prices in Catalan.", visibleText: ["CINEMA", "CINE", "SESSIÓ", "SESIÓN", "ENTRADA", "SALA", "V.O.S.", "V.O.S.E.", "APTA PER A TOTS ELS PÚBLICS", "APTA PARA TODOS LOS PÚBLICOS"] } },
  41: { type: "document", image: { source: "unsplash", query: "handwritten form paperwork pen desk lost and found claim", description: "A TMB Barcelona lost-and-found (objectes perduts) claim form filled in with the description of a lost wallet, date, line and station.", visibleText: ["OBJECTES PERDUTS", "OBJETOS PERDIDOS", "DESCRIPCIÓ", "DESCRIPCIÓN", "DATA DE PÈRDUA", "FECHA DE PÉRDIDA", "LÍNIA", "LÍNEA", "ESTACIÓ", "ESTACIÓN"] } },
  42: { type: "overheard", image: { source: "unsplash", query: "spanish doctor patient clinic consultation office barcelona", description: "A general-practice doctor at a CAP Gòtic in Barcelona speaking across a desk to a foreign patient about symptoms.", visibleText: ["QUÈ LI PASSA?", "¿QUÉ LE OCURRE?", "EM FA MAL", "ME DUELE", "DES DE QUAN?", "DESDE CUÁNDO", "RECEPTA", "RECETA", "FEBRE", "FIEBRE", "CAP", "CABEZA", "GOLA", "GARGANTA"] } },
  43: { type: "document", image: { source: "unsplash", query: "spanish police report form denuncia theft paper mossos esquadra", description: "A Mossos d'Esquadra denuncia form in Barcelona, partially completed, for a stolen wallet with description, time, and place of the incident.", visibleText: ["DENÚNCIA", "DENUNCIA", "ROBATORI", "ROBO", "LLOC DELS FETS", "LUGAR DE LOS HECHOS", "DATA", "FECHA", "DESCRIPCIÓ", "DESCRIPCIÓN"] } },
  44: { type: "sign", image: { source: "unsplash", query: "spanish phone store service ticket queue number sign barcelona", description: "The in-store queuing signage at a Movistar shop on Plaça Catalunya — a 'Demani el torn' numbered-ticket dispenser with the current turno displayed.", visibleText: ["DEMANI EL TORN", "PIDA EL TURNO", "TORN", "TURNO", "ESPEREU EL VOSTRE TORN", "ESPERE SU TURNO", "ATENCIÓ AL CLIENT", "ATENCIÓN AL CLIENTE"] } },
  45: { type: "document", image: { source: "unsplash", query: "bus stop schedule timetable printed barcelona tmb night bus", description: "A TMB Barcelona night-bus (NitBus) printed timetable stuck to a Plaça Catalunya stop, listing route N3, intermediate stops, and arrival times.", visibleText: ["TMB", "NITBUS", "LÍNIA N3", "LÍNEA N3", "PARADA", "SORTIDA", "SALIDA", "ARRIBADA", "LLEGADA", "LABORABLES", "FESTIUS", "FESTIVOS"] } },
  46: { type: "audio_announcement", image: null },
  47: { type: "overheard", image: null },
  48: { type: "sign", image: { source: "streetview", lat: 41.2971, lng: 2.0785, heading: 60, pitch: 10, description: "The exterior of Barcelona-El Prat Airport Terminal 1 departures at the drop-off curb — travelers heading inside with luggage trolleys, bilingual departure signage visible.", visibleText: ["SORTIDES", "SALIDAS", "FACTURACIÓ", "FACTURACIÓN", "EMBARCAMENT", "EMBARQUE", "SEGURETAT", "SEGURIDAD", "PORTA", "PUERTA", "T1"] } },
  49: { type: "advertisement", image: { source: "unsplash", query: "duty free airport display sign price promotion ham wine catalunya", description: "A duty-free promotional display at El Prat Terminal 1 — gift sets of cava, torró (turrón), and Iberian ham with ‘Duty Free’ and ‘Promoció’ signage and euro prices.", visibleText: ["DUTY FREE", "PROMOCIÓ", "PROMOCIÓN", "ESTALVIA", "AHORRA", "DES DE", "DESDE", "CAVA", "TORRÓ", "TURRÓN", "€"] } },
  50: { type: "audio_announcement", image: null },
};

// ============================================================
// Per-lesson image overrides — hand-picked URLs or Street View
// coordinates that bypass the normal fallback chain entirely.
//
// Shape (one of):
//   { source: "url",        url: "https://..." }               // any public image URL — fetched, vision-skipped, uploaded as-is
//   { source: "streetview", lat: N, lng: N, heading: N, pitch: N } // forced Street View shot
//
// Use these for lessons the auto-fallback can't satisfy — niche
// scene types Unsplash doesn't cover (gym interiors, boarding
// passes, specific Madrid storefronts). When an override is present
// for (city, orderIndex), it's the ONLY strategy tried; vision is
// still run to extract visible text for the content prompt but
// cannot reject the image.
// ============================================================

const MADRID_OVERRIDES = {
  // Example — uncomment and fill in to force a specific image:
  // 30: { source: "url", url: "https://example.com/gym.jpg" },
  // 2:  { source: "streetview", lat: 40.4938, lng: -3.5706, heading: 90, pitch: 5 },
};

const BARCELONA_OVERRIDES = {};

// Which lesson plan + character set to use for a given city.
const CITY_PLANS = {
  Madrid:    { plan: MADRID_LESSON_PLAN,    characters: MADRID_CHARACTERS,    overrides: MADRID_OVERRIDES,    bilingualContext: null },
  Barcelona: { plan: BARCELONA_LESSON_PLAN, characters: BARCELONA_CHARACTERS, overrides: BARCELONA_OVERRIDES, bilingualContext: "Barcelona is bilingual. Catalan (català) is the civic + transit + signage default; Castilian Spanish (castellà/español) is the spoken commerce language. Every sign in this city shows BOTH; most locals your age switch fluidly. When the visible image contains Catalan words paired with their Castilian equivalents, teach BOTH in the decodeSteps (label each wordOrPhrase with its language in parentheses, e.g. ‘Sortida (Catalan)’ / ‘Salida (Castilian)’). In overheard audio, default to Castilian unless the plan or vision explicitly says Catalan-only; sprinkle one Catalan phrase per audio lesson where natural (greetings, bon dia, moltes gràcies)." },
};

// ============================================================
// CLI
// ============================================================

function parseArgs(argv) {
  const flags = {
    dryRun: true, live: false, withImages: true,
    resume: true, reset: false, verbose: false,
    city: "Madrid", lesson: null, lessons: null, limit: null,
    // Sleep between lessons so we stay well under Unsplash's demo-tier
    // rate limit (50 req/hour). Each image lesson can issue ~8-20
    // Unsplash calls in the worst case, so pausing a second or two
    // between lessons keeps us from brushing the ceiling during longer
    // runs.
    sleepMs: 1500,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") { flags.dryRun = true; flags.live = false; }
    else if (a === "--live") { flags.live = true; flags.dryRun = false; }
    else if (a === "--skip-images") { flags.withImages = false; }
    else if (a === "--with-images") { flags.withImages = true; }
    else if (a === "--resume") { flags.resume = true; }
    else if (a === "--no-resume") { flags.resume = false; }
    else if (a === "--reset") { flags.reset = true; }
    else if (a === "--verbose") { flags.verbose = true; }
    else if (a === "--city") { flags.city = argv[++i]; }
    else if (a === "--lesson") { flags.lesson = parseInt(argv[++i], 10); }
    else if (a === "--lessons") { flags.lessons = argv[++i].split(",").map((n) => parseInt(n, 10)); }
    else if (a === "--limit") { flags.limit = parseInt(argv[++i], 10); }
    else if (a === "--sleep-ms") { flags.sleepMs = parseInt(argv[++i], 10); }
    else if (a === "--preview-dir") { flags.previewDir = argv[++i]; }
    else { console.error(`unknown flag: ${a}`); process.exit(1); }
  }
  return flags;
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) { console.error(`Missing env: ${name}`); process.exit(1); }
  return v;
}

// ============================================================
// Retry
// ============================================================

function markRetryable(err) { err.retryable = true; return err; }

// Transport/network errors that should be retried regardless of what
// the caller said — DNS failures, connection resets, aborted sockets,
// rate-limit buckets that don't surface as HTTP status codes.
function looksLikeNetworkError(err) {
  const code = err?.cause?.code ?? err?.code;
  if (code && /^(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR|EPIPE|EHOSTUNREACH)/.test(code)) return true;
  const msg = String(err?.message ?? "").toLowerCase();
  return /fetch failed|network|socket hang up|connection|timeout|aborted|dns/.test(msg);
}

async function withRetry(label, fn, { maxAttempts = 5, baseDelayMs = 800, backoffMs } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      const isRetryable = err?.retryable === true || looksLikeNetworkError(err);
      if (!isRetryable || attempt === maxAttempts) throw err;
      const delay = Array.isArray(backoffMs)
        ? (backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1])
        : baseDelayMs * Math.pow(2, attempt - 1);
      console.error(`[retry] ${label} attempt ${attempt} failed (${err.message.slice(0, 200)}); waiting ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// Retry policy used for every external image-related call (Unsplash
// search, image downloads). 3 tries, 2s → 5s → 10s backoff; network
// errors are automatically retryable even when the caller didn't mark
// them.
const IMAGE_RETRY = { maxAttempts: 3, backoffMs: [2000, 5000, 10000] };

// ============================================================
// Supabase REST
// ============================================================

function makeSupabase({ url, key }) {
  const base = url.replace(/\/$/, "");
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  async function req(method, path, { body, prefer } = {}) {
    const res = await fetch(`${base}/rest/v1${path}`, {
      method,
      headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`supabase ${method} ${path} ${res.status}: ${text.slice(0, 300)}`);
      if (res.status === 429 || res.status >= 500) markRetryable(err);
      throw err;
    }
    if (res.status === 204) return null;
    return res.json();
  }
  return {
    get:    (path)        => withRetry(`GET ${path}`,    () => req("GET",    path)),
    post:   (path, body)  => withRetry(`POST ${path}`,   () => req("POST",   path, { body, prefer: "return=representation" })),
    patch:  (path, body)  => withRetry(`PATCH ${path}`,  () => req("PATCH",  path, { body, prefer: "return=representation" })),
    delete: (path)        => withRetry(`DELETE ${path}`, () => req("DELETE", path)),
  };
}

// ============================================================
// Anthropic
// ============================================================

async function callClaude({ apiKey, systemPrompt, userPrompt, maxTokens = 4000 }) {
  return withRetry("anthropic", async () => {
    const res = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`anthropic ${res.status}: ${text.slice(0, 400)}`);
      if (res.status === 429 || res.status >= 500) markRetryable(err);
      throw err;
    }
    const json = await res.json();
    const text = json.content?.[0]?.text ?? "";
    return { text, usage: json.usage };
  });
}

function extractJson(text) {
  let s = text.trim();
  if (s.startsWith("```")) {
    s = s.replace(/^```(?:json)?\s*\n?/, "").replace(/\n?```\s*$/, "");
  }
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first !== -1 && last !== -1 && last > first) s = s.slice(first, last + 1);
  return JSON.parse(s);
}

// ============================================================
// Image sources — Unsplash Search API + Google Street View Static
// ============================================================

// Fetch up to N Unsplash candidates for a query so the caller can walk
// the list and skip bad matches that vision flags as unsuitable.
async function fetchUnsplashCandidates({ query, accessKey, perPage = 8 }) {
  return withRetry(`unsplash:${query.slice(0, 40)}`, async () => {
    const u = new URL("https://api.unsplash.com/search/photos");
    u.searchParams.set("query", query);
    u.searchParams.set("per_page", String(perPage));
    u.searchParams.set("orientation", "landscape");
    u.searchParams.set("content_filter", "high");
    const res = await fetch(u, {
      headers: {
        Authorization: `Client-ID ${accessKey}`,
        "Accept-Version": "v1",
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`unsplash ${res.status}: ${text.slice(0, 200)}`);
      if (res.status === 429 || res.status >= 500) markRetryable(err);
      throw err;
    }
    const json = await res.json();
    const results = Array.isArray(json.results) ? json.results : [];
    return results
      .map((r) => r.urls?.regular ?? r.urls?.full ?? r.urls?.small)
      .filter(Boolean);
  }, IMAGE_RETRY);
}

// Build a Google Street View Static API URL. The URL itself IS the
// image — we don't fetch it client-side, we download it in `fetchImage`
// below and upload the bytes to Supabase Storage.
function buildStreetViewUrl({ lat, lng, heading = 0, pitch = 0, apiKey }) {
  const u = new URL("https://maps.googleapis.com/maps/api/streetview");
  u.searchParams.set("size", "800x500");
  u.searchParams.set("location", `${lat},${lng}`);
  u.searchParams.set("heading", String(heading));
  u.searchParams.set("pitch", String(pitch));
  u.searchParams.set("fov", "90");
  u.searchParams.set("key", apiKey);
  return u.toString();
}

// Given a resolved external URL (Unsplash CDN or Street View endpoint),
// download its bytes.
async function fetchImageBytes(url) {
  return withRetry(`download-image ${url.slice(0, 60)}`, async () => {
    const res = await fetch(url);
    if (!res.ok) {
      const err = new Error(`download ${url.slice(0, 80)} ${res.status}`);
      if (res.status === 429 || res.status >= 500) markRetryable(err);
      throw err;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength < 1024) {
      throw new Error(`download too small (${buf.byteLength}B) — likely error response`);
    }
    return buf;
  }, IMAGE_RETRY);
}

// ============================================================
// Document rendering — when Unsplash doesn't have the right photo
// for a lesson scene (close-up of a boarding pass, Spanish menú del
// día, Cines Callao showtimes), we render a Spanish-only mock
// document with Playwright instead. Templates are keyed on
// plan.image.template ("boarding_pass" | "menu_del_dia" |
// "cinema_board"). Each template is a self-contained HTML page that
// takes a `visibleText[]` list from the plan so that Claude's lesson
// prompt (built from the vision pass) is still grounded in the same
// vocabulary the lesson is meant to teach.
//
// Every rendered document carries a small "SAMPLE" mark in a corner
// so it can't be mistaken for a real document.
// ============================================================

let _playwrightBrowser = null;
async function getRenderBrowser() {
  if (_playwrightBrowser) return _playwrightBrowser;
  _playwrightBrowser = await chromium.launch({ headless: true });
  return _playwrightBrowser;
}
async function closeRenderBrowser() {
  if (_playwrightBrowser) {
    try { await _playwrightBrowser.close(); } catch {}
    _playwrightBrowser = null;
  }
}

const SAMPLE_MARK_CSS = `
.sample-mark {
  position: absolute;
  top: 12px;
  right: 14px;
  padding: 2px 8px;
  background: rgba(0,0,0,0.06);
  color: #666;
  font: 11px/1 'SF Mono', Menlo, Consolas, monospace;
  letter-spacing: 1.5px;
  border: 1px solid rgba(0,0,0,0.12);
  border-radius: 2px;
  text-transform: uppercase;
}
`;

const DOCUMENT_TEMPLATES = {
  boarding_pass: () => `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f0ece4; font-family: 'Helvetica Neue', Arial, sans-serif; color: #111; }
    .card { position: relative; width: 760px; margin: 40px auto; background: #fff; border: 1px solid #ccc; box-shadow: 0 4px 24px rgba(0,0,0,0.08); overflow: hidden; }
    .bar { background: #c8102e; color: #fff; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; }
    .bar .brand { font-weight: 800; font-size: 22px; letter-spacing: 3px; }
    .bar .class { font-size: 13px; letter-spacing: 1.5px; opacity: 0.9; }
    .body { display: grid; grid-template-columns: 1.4fr 1fr; }
    .stub { padding: 22px 24px; border-right: 1px dashed #ccc; }
    .cut { padding: 22px 24px; }
    .row { display: flex; gap: 22px; margin-bottom: 14px; }
    .field { flex: 1; }
    .lbl { font-size: 9.5px; letter-spacing: 2px; color: #888; text-transform: uppercase; margin-bottom: 4px; }
    .val { font-size: 17px; font-weight: 700; }
    .route { font-size: 36px; font-weight: 800; letter-spacing: 2px; margin: 6px 0 2px; }
    .route small { font-size: 12px; font-weight: 500; color: #666; letter-spacing: 1px; }
    .footer { background: #f6f3ec; border-top: 1px solid #e3ddce; padding: 10px 24px; font-size: 10px; letter-spacing: 1px; color: #666; text-transform: uppercase; display: flex; justify-content: space-between; }
    .barcode { font-family: 'Libre Barcode 128', monospace; font-size: 46px; letter-spacing: 1px; line-height: 1; margin-top: 6px; color: #111; }
    ${SAMPLE_MARK_CSS}
  </style></head><body>
    <div class="card">
      <div class="sample-mark">Sample</div>
      <div class="bar">
        <div class="brand">IBERIA</div>
        <div class="class">TARJETA DE EMBARQUE</div>
      </div>
      <div class="body">
        <div class="stub">
          <div class="row">
            <div class="field"><div class="lbl">Nombre</div><div class="val">GARCÍA LÓPEZ / M</div></div>
            <div class="field"><div class="lbl">Vuelo</div><div class="val">IB 3419</div></div>
          </div>
          <div class="row">
            <div class="field"><div class="lbl">Origen</div><div class="route">MAD <small>Madrid</small></div></div>
            <div class="field"><div class="lbl">Destino</div><div class="route">BCN <small>Barcelona</small></div></div>
          </div>
          <div class="row">
            <div class="field"><div class="lbl">Fecha</div><div class="val">15 MAY</div></div>
            <div class="field"><div class="lbl">Embarque</div><div class="val">08:40</div></div>
            <div class="field"><div class="lbl">Salida</div><div class="val">09:10</div></div>
          </div>
          <div class="row">
            <div class="field"><div class="lbl">Puerta</div><div class="val">B27</div></div>
            <div class="field"><div class="lbl">Asiento</div><div class="val">14C</div></div>
            <div class="field"><div class="lbl">Grupo</div><div class="val">3</div></div>
          </div>
        </div>
        <div class="cut">
          <div class="row"><div class="field"><div class="lbl">Pasajero</div><div class="val">GARCÍA / M</div></div></div>
          <div class="row"><div class="field"><div class="lbl">Vuelo</div><div class="val">IB 3419</div></div></div>
          <div class="row"><div class="field"><div class="lbl">Fecha</div><div class="val">15 MAY</div></div></div>
          <div class="row"><div class="field"><div class="lbl">Puerta</div><div class="val">B27</div></div></div>
          <div class="row"><div class="field"><div class="lbl">Asiento</div><div class="val">14C</div></div></div>
          <div class="row"><div class="field"><div class="lbl">Embarque</div><div class="val">08:40</div></div></div>
          <div class="barcode">||||  |||  | |||| ||  ||||| | ||</div>
        </div>
      </div>
      <div class="footer"><span>MAD → BCN · IB 3419 · 15 MAY</span><span>Terminal T4 · Grupo 3</span></div>
    </div>
  </body></html>`,

  menu_del_dia: () => `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
    body { margin: 0; background: #f2ede0; font-family: 'Georgia', 'Palatino', serif; color: #2a1e12; }
    .sheet { position: relative; width: 640px; margin: 40px auto; background: #fff8ea; padding: 44px 52px 38px; border: 1px solid #c9bfa2; box-shadow: 0 6px 24px rgba(0,0,0,0.08); }
    .top { text-align: center; border-bottom: 2px solid #8b1a1a; padding-bottom: 14px; margin-bottom: 20px; }
    .top .name { font-size: 20px; letter-spacing: 6px; color: #8b1a1a; }
    .top h1 { margin: 10px 0 2px; font-size: 38px; letter-spacing: 1px; font-weight: 700; }
    .top .sub { font-size: 12px; letter-spacing: 3px; color: #7a6a4a; text-transform: uppercase; margin-top: 4px; }
    h2 { font-size: 15px; letter-spacing: 3px; color: #8b1a1a; text-transform: uppercase; margin: 22px 0 8px; border-bottom: 1px dotted #c9bfa2; padding-bottom: 4px; }
    .dish { display: flex; justify-content: space-between; margin: 7px 0; font-size: 15px; }
    .dish .name-col { }
    .dish .dots { flex: 1; margin: 0 8px; border-bottom: 1px dotted #b8ac8a; align-self: flex-end; height: 10px; }
    .price { color: #5a4420; font-weight: 700; }
    .foot { margin-top: 28px; text-align: center; border-top: 2px solid #8b1a1a; padding-top: 14px; }
    .foot .incl { font-size: 13px; letter-spacing: 2px; color: #7a6a4a; text-transform: uppercase; }
    .foot .total { font-size: 32px; font-weight: 700; color: #8b1a1a; margin-top: 6px; }
    .foot .iva { font-size: 10px; letter-spacing: 2px; color: #999; text-transform: uppercase; margin-top: 4px; }
    ${SAMPLE_MARK_CSS}
  </style></head><body>
    <div class="sheet">
      <div class="sample-mark">Sample</div>
      <div class="top">
        <div class="name">CASA CARMEN</div>
        <h1>Menú del Día</h1>
        <div class="sub">Lunes a Viernes · 13:00 – 16:00</div>
      </div>
      <h2>Entrantes · Primero</h2>
      <div class="dish"><span class="name-col">Gazpacho andaluz</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Ensalada mixta de la casa</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Croquetas caseras de jamón</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Lentejas estofadas</span><span class="dots"></span></div>
      <h2>Segundo</h2>
      <div class="dish"><span class="name-col">Merluza a la plancha</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Pollo asado con patatas</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Solomillo de cerdo al Pedro Ximénez</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Albóndigas en salsa</span><span class="dots"></span></div>
      <h2>Postre</h2>
      <div class="dish"><span class="name-col">Flan casero</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Arroz con leche</span><span class="dots"></span></div>
      <div class="dish"><span class="name-col">Fruta de temporada</span><span class="dots"></span></div>
      <div class="foot">
        <div class="incl">Pan y bebida incluidos</div>
        <div class="total">14,50 €</div>
        <div class="iva">IVA incluido</div>
      </div>
    </div>
  </body></html>`,

  cinema_board: () => `<!doctype html><html lang="es"><head><meta charset="utf-8"><style>
    body { margin: 0; background: #0b0b14; font-family: 'Helvetica Neue', Arial, sans-serif; color: #f5f1dc; }
    .board { position: relative; width: 760px; margin: 40px auto; background: linear-gradient(180deg,#141022 0%,#1b1530 100%); padding: 34px 40px 30px; border: 3px solid #f0c75e; box-shadow: 0 0 0 1px #000 inset, 0 10px 40px rgba(0,0,0,0.5); }
    .brand { text-align: center; color: #f0c75e; font-size: 44px; letter-spacing: 10px; font-weight: 800; text-shadow: 0 0 12px rgba(240,199,94,0.5); }
    .sub { text-align: center; color: #f5f1dc; letter-spacing: 6px; font-size: 13px; margin: 6px 0 24px; opacity: 0.85; }
    .row { display: grid; grid-template-columns: 1.4fr 0.7fr 0.4fr; gap: 14px; align-items: baseline; padding: 14px 10px; border-bottom: 1px dotted rgba(240,199,94,0.35); }
    .title { font-size: 22px; font-weight: 700; letter-spacing: 1px; }
    .meta { font-size: 11px; letter-spacing: 3px; color: #f0c75e; opacity: 0.9; text-transform: uppercase; }
    .times { font-size: 15px; letter-spacing: 2px; text-align: right; }
    .sala { font-size: 11px; color: #d5cbaa; letter-spacing: 2px; text-align: right; }
    .foot { margin-top: 26px; display: flex; justify-content: space-between; font-size: 12px; letter-spacing: 3px; color: #f0c75e; text-transform: uppercase; }
    .foot .box { border: 1px solid rgba(240,199,94,0.5); padding: 6px 10px; }
    ${SAMPLE_MARK_CSS}
    .sample-mark { background: rgba(255,255,255,0.1); color: #f5f1dc; border-color: rgba(240,199,94,0.4); }
  </style></head><body>
    <div class="board">
      <div class="sample-mark">Sample</div>
      <div class="brand">CINES CALLAO</div>
      <div class="sub">CARTELERA · PLAZA DEL CALLAO · MADRID</div>
      <div class="row">
        <div class="title">La Sombra del Viento<div class="meta">V.O.S.E. · APTA PARA TODOS LOS PÚBLICOS</div></div>
        <div class="times">17:30 · 20:00 · 22:30</div>
        <div class="sala">SALA 1</div>
      </div>
      <div class="row">
        <div class="title">Noches de Madrid<div class="meta">NO RECOMENDADA MENORES 12</div></div>
        <div class="times">18:15 · 21:00</div>
        <div class="sala">SALA 2</div>
      </div>
      <div class="row">
        <div class="title">El Último Verano<div class="meta">V.O.S.E. · ESTRENO</div></div>
        <div class="times">16:45 · 19:30 · 22:15</div>
        <div class="sala">SALA 3</div>
      </div>
      <div class="foot">
        <div class="box">ENTRADA GENERAL · 9,50 €</div>
        <div class="box">TAQUILLA · ABIERTA 16:00 – 23:30</div>
      </div>
    </div>
  </body></html>`,
};

// Sniff image bytes to pick the right media type. PNG magic bytes
// are 89 50 4E 47; JPEG starts with FF D8 FF. Fall back to JPEG for
// unknown bytes (that's the historical default from Unsplash).
function sniffImageMediaType(bytes) {
  if (bytes?.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes?.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes?.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes?.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return "image/webp";
  return "image/jpeg";
}

async function renderDocumentToPng({ template }) {
  const tmpl = DOCUMENT_TEMPLATES[template];
  if (!tmpl) throw new Error(`unknown render template: ${template}`);
  const html = tmpl();
  const browser = await getRenderBrowser();
  const ctx = await browser.newContext({ viewport: { width: 860, height: 1100 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.setContent(html, { waitUntil: "load" });
  // Screenshot only the rendered card — Playwright returns Buffer bytes.
  const el = await page.$(".card, .sheet, .board");
  const bytes = el
    ? await el.screenshot({ type: "png" })
    : await page.screenshot({ type: "png", fullPage: false });
  await ctx.close();
  return new Uint8Array(bytes);
}

// ============================================================
// Vision — have Claude look at the fetched image and extract the
// actual visible content before we write the lesson. This is what
// closes the loop between "image we got" and "lesson we author" so
// the content is grounded in the real photo rather than in a hint.
// ============================================================

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return Buffer.from(binary, "binary").toString("base64");
}

async function describeImageWithClaude({ apiKey, bytes, mediaType, planHint, city }) {
  const cityLabel = city ?? "the lesson's city";
  const hintBlock = planHint
    ? `Planned lesson scene — the image MUST show this specific kind of subject:
  Scenario: ${planHint.description}
  Expected visible-text / signage words (any one or two appearing is a strong positive signal): ${(planHint.visibleText ?? []).join(", ") || "(none)"}`
    : "";
  const userText = `Look at this photo and describe exactly what is in it, for an immersive traveler's language-learning lesson set in ${cityLabel}.

${hintBlock}

Respond with ONE JSON object:
{
  "sceneDescription": "A 1-2 sentence description of what the photo actually shows. Be literal — if the planning hint said 'metro sign' but the photo shows a street scene, describe the street scene.",
  "visibleText": ["<every piece of visible text / signage / branding you can read in the image, verbatim, in whatever language it appears. EXCLUDE numeric-only elements like temperatures (24.6°C), times (09:43), percentages (39%), dates, phone numbers, prices — those are not teachable vocabulary. INCLUDE only word-level signage, brand names, store labels.>"],
  "visibleObjects": ["<up to 6 notable objects or elements a traveler would notice>"],
  "suitable": true | false,
  "unsuitableReason": "<SET suitable=false (and fill in this reason) if ANY of these are true:\n    (1) the image is from a different country (Indonesia/India/UK/Japan/Australia/Germany/etc.) or shows text in a wrong language (English-only, Chinese, Japanese) — a stock airport shot with a US passport is NOT suitable for a Spanish lesson;\n    (2) the image shows a DIFFERENT scene type than the planned scenario — a Madrid street / landmark / cityscape when the plan calls for a document, menu, or interior; a produce stall when the plan calls for a fishmonger; a stadium when the plan calls for a gym. Mere locale match is not enough — the subject must match the planned scene type described above;\n    (3) the image is clearly generic stock art rather than a believable real-location photo.\n  SET suitable=true ONLY when BOTH the country/language AND the specific scene type match the planned scenario. Omit unsuitableReason if suitable=true.>"
}

Return only JSON. No prose. No code fences.`;

  const res = await withRetry("anthropic-vision", async () => {
    const r = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 800,
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: bytesToBase64(bytes) } },
            { type: "text", text: userText },
          ],
        }],
      }),
    });
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      const err = new Error(`anthropic-vision ${r.status}: ${text.slice(0, 400)}`);
      if (r.status === 429 || r.status >= 500) markRetryable(err);
      throw err;
    }
    return r.json();
  });

  const text = res.content?.[0]?.text ?? "";
  const parsed = extractJson(text);
  parsed._usage = res.usage ?? null;
  return parsed;
}

// ============================================================
// Supabase Storage upload
// ============================================================

function citySlug(city) {
  return city.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function storagePathFor(city, orderIndex, mediaType = "image/jpeg") {
  const ext = mediaType === "image/png" ? "png" : mediaType === "image/webp" ? "webp" : "jpg";
  return `${citySlug(city)}/L${orderIndex}.${ext}`;
}

function publicStorageUrl(supabaseUrl, path) {
  return `${supabaseUrl.replace(/\/$/, "")}/storage/v1/object/public/${STORAGE_BUCKET}/${path}`;
}

async function uploadToStorage({ supabaseUrl, serviceKey, path, bytes, contentType = "image/jpeg" }) {
  return withRetry(`upload ${path}`, async () => {
    const res = await fetch(
      `${supabaseUrl.replace(/\/$/, "")}/storage/v1/object/${STORAGE_BUCKET}/${path}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          apikey: serviceKey,
          "Content-Type": contentType,
          "x-upsert": "true",
        },
        body: bytes,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`storage upload ${res.status}: ${text.slice(0, 200)}`);
      if (res.status === 429 || res.status >= 500) markRetryable(err);
      throw err;
    }
    return await res.json().catch(() => ({}));
  });
}

// Resolve the lesson's image plan: fetch URL, download bytes, run
// Claude vision to describe what the photo actually shows, and (in
// live mode) upload to Supabase Storage.
//
// Returns { url, source, vision } where `vision` holds the ground-truth
// scene description + visible-text list extracted from the real photo.
// The content prompt uses `vision` (not the plan hint) so the generated
// lesson is grounded in what the learner will actually see.
// Build an ordered list of image-search strategies for a lesson:
//   (a) the planned source
//   (b) the "other" source (Street View ↔ Unsplash) when possible
//   (c) 2-3 alternative Unsplash queries derived from visibleText + city
// Each strategy returns a list of URL candidates; vision picks the
// best match from each, and the first strategy that produces a
// suitable photo wins. If NONE produce a suitable photo, the lesson
// is marked "needs review" and skipped (no loop).
function buildImageStrategies({ plan, override, city, country, unsplashKey, mapsKey }) {
  const img = plan.image;
  if (!img) return [];
  const strategies = [];

  // (0) Per-lesson override — trust the user's hand-pick. Vision is
  // still run for visible-text extraction but cannot reject.
  if (override) {
    if (override.source === "url" && override.url) {
      strategies.push({
        label: `override-url:"${override.url.slice(0, 60)}"`,
        source: "override",
        trusted: true,
        fetch: async () => [override.url],
      });
    } else if (override.source === "streetview" && mapsKey && override.lat != null && override.lng != null) {
      strategies.push({
        label: `override-streetview:${override.lat},${override.lng}`,
        source: "streetview",
        trusted: true,
        fetch: async () => [buildStreetViewUrl({
          lat: override.lat, lng: override.lng,
          heading: override.heading ?? 0, pitch: override.pitch ?? 0,
          apiKey: mapsKey,
        })],
      });
    }
  }

  // (a0) Primary render strategy — when the plan asks for a locally
  // rendered Spanish document (boarding pass, menú del día, cinema
  // board) we skip search entirely. Vision still runs to extract the
  // visible text so the content prompt stays grounded in the image;
  // it cannot reject (the document matches by construction).
  if (img.source === "render" && img.template) {
    strategies.push({
      label: `render:${img.template}`,
      source: "render",
      trusted: true,
      fetch: async () => {
        const bytes = await renderDocumentToPng({ template: img.template });
        return [{ url: `rendered:${img.template}`, bytes }];
      },
    });
  }

  // (a) The planned source.
  if (img.source === "streetview" && mapsKey && img.lat != null && img.lng != null) {
    strategies.push({
      label: "planned-streetview",
      source: "streetview",
      fetch: async () => [buildStreetViewUrl({
        lat: img.lat, lng: img.lng,
        heading: img.heading ?? 0, pitch: img.pitch ?? 0,
        apiKey: mapsKey,
      })],
    });
  } else if (img.source === "unsplash" && unsplashKey) {
    strategies.push({
      label: `planned-unsplash:"${img.query}"`,
      source: "unsplash",
      fetch: async () => fetchUnsplashCandidates({ query: img.query, accessKey: unsplashKey }),
    });
  }

  // (a2) Author-specified fallback queries. These sit between the
  // primary and auto-generated alternatives — for lessons where Unsplash
  // needs a hand-tuned retry to find the right scene type.
  if (Array.isArray(img.fallbackQueries) && unsplashKey) {
    for (const fq of img.fallbackQueries) {
      const qt = String(fq).trim().slice(0, 100);
      if (!qt) continue;
      strategies.push({
        label: `planned-fallback:"${qt}"`,
        source: "unsplash",
        fetch: async () => fetchUnsplashCandidates({ query: qt, accessKey: unsplashKey }),
      });
    }
  }

  // (b) The other source — only meaningful if the planned one has a
  // Street View lat/lng (so we can also search Unsplash from the
  // description) or vice versa.
  if (img.source === "streetview" && unsplashKey) {
    // Derive an Unsplash query from the plan description.
    const derived = `${city} ${country} ${img.description?.split(/[—.,]/)[0] ?? ""}`.slice(0, 120);
    strategies.push({
      label: `fallback-unsplash:"${derived.trim()}"`,
      source: "unsplash",
      fetch: async () => fetchUnsplashCandidates({ query: derived.trim(), accessKey: unsplashKey }),
    });
  } else if (img.source === "unsplash" && mapsKey && img.lat != null && img.lng != null) {
    strategies.push({
      label: "fallback-streetview",
      source: "streetview",
      fetch: async () => [buildStreetViewUrl({
        lat: img.lat, lng: img.lng,
        heading: img.heading ?? 0, pitch: img.pitch ?? 0,
        apiKey: mapsKey,
      })],
    });
  }

  // (c) 2-3 generated Unsplash queries from visibleText + city + country.
  // These are broader queries that should catch the same scene type
  // even when the specific brand / landmark query misses.
  if (unsplashKey) {
    const words = (img.visibleText ?? []).filter((w) => w && !w.startsWith("€"));
    const queries = [];
    if (words.length > 0) {
      // Query 1: scene-first + top 2 vocab words
      queries.push(`${city} ${country} ${words.slice(0, 2).join(" ")}`);
      // Query 2: just the lesson type + city + country
      queries.push(`${plan.type} ${city} ${country}`);
      // Query 3: a middle vocab word as the subject
      if (words.length >= 3) queries.push(`${words[Math.min(2, words.length - 1)]} ${city} ${country}`);
    } else {
      queries.push(`${plan.type} ${city} ${country}`);
    }
    for (const q of queries.slice(0, 3)) {
      const qt = q.replace(/\s+/g, " ").trim().slice(0, 100);
      strategies.push({
        label: `alt-unsplash:"${qt}"`,
        source: "unsplash",
        fetch: async () => fetchUnsplashCandidates({ query: qt, accessKey: unsplashKey }),
      });
    }
  }

  // (d) Last-ditch render fallback. Lessons like L40 (Cines Callao)
  // use Street View as primary but fall back to rendering a mock
  // board if every search strategy fails. Trusted — vision runs for
  // text extraction but cannot reject.
  if (img.renderFallback && img.renderFallback.template) {
    const tmpl = img.renderFallback.template;
    strategies.push({
      label: `render-fallback:${tmpl}`,
      source: "render",
      trusted: true,
      fetch: async () => {
        const bytes = await renderDocumentToPng({ template: tmpl });
        return [{ url: `rendered:${tmpl}`, bytes }];
      },
    });
  }

  return strategies;
}

// Vision-level rejection: anything showing text/signage from a wrong
// country or wrong language. Reads vision.unsuitableReason for hints.
function visionSaysWrongCountry(vision, city) {
  if (!vision) return false;
  if (vision.suitable === false || vision.suitableForMadridLesson === false) {
    return true;
  }
  const reason = (vision.unsuitableReason ?? "").toLowerCase();
  const otherCountries = /indian|indonesia|japanese|australian|british|uk |united kingdom|german|russian|chinese|thai|vietnamese|korean|arabic/;
  if (otherCountries.test(reason)) return true;
  // Scene description also sometimes mentions it
  const scene = (vision.sceneDescription ?? "").toLowerCase();
  const otherLocales = /makassar|mumbai|tokyo|sydney|london|berlin|moscow|bangkok|hanoi/;
  if (otherLocales.test(scene)) return true;
  return false;
}

async function resolveAndStashImage({
  plan, override, city, country, orderIndex,
  unsplashKey, mapsKey, anthropicKey,
  supabaseUrl, serviceKey,
  skipUpload,
}) {
  if (!plan.image) return null;

  const strategies = buildImageStrategies({
    plan, override, city, country, unsplashKey, mapsKey,
  });
  if (strategies.length === 0) {
    throw new Error(`L${orderIndex}: no image strategies available (check env keys)`);
  }

  // Walk each strategy; for each, fetch up to 8 candidates and let
  // vision pick the first SUITABLE one (BOTH country match AND scene-
  // type match per the tightened vision prompt). First strategy to
  // yield a suitable image wins. If NONE of the strategies produce a
  // suitable image, we mark the lesson "needs review" — we do NOT
  // accept an off-topic Madrid-scene fallback.
  //
  // Trusted strategies (per-lesson overrides) skip the vision check
  // entirely — vision still runs so the content prompt gets visibleText
  // but the image is accepted as-is.
  let chosen = null;
  let chosenSource = null;
  let lastReason = null;
  let visionTokens = { input: 0, output: 0 };

  for (const strat of strategies) {
    let candidates;
    try {
      candidates = await strat.fetch();
    } catch (err) {
      console.log(`         STRAT-FAIL ${strat.label}: ${err.message.slice(0, 120)}`);
      continue;
    }
    if (!candidates || candidates.length === 0) {
      console.log(`         STRAT-EMPTY ${strat.label}: no candidates`);
      continue;
    }
    for (let i = 0; i < Math.min(candidates.length, 8); i++) {
      const c = candidates[i];
      const url = typeof c === "string" ? c : c.url;
      let bytes = (typeof c === "object" && c.bytes) ? c.bytes : null;
      if (!bytes) {
        try {
          bytes = await fetchImageBytes(url);
        } catch (err) {
          console.log(`         FETCH-FAIL ${strat.label} candidate ${i + 1}: ${err.message.slice(0, 80)}`);
          continue;
        }
      }
      const mediaType = sniffImageMediaType(bytes);
      const vision = await describeImageWithClaude({
        apiKey: anthropicKey, bytes, mediaType, planHint: plan.image, city,
      });
      if (vision?._usage) {
        visionTokens.input += vision._usage.input_tokens ?? 0;
        visionTokens.output += vision._usage.output_tokens ?? 0;
      }
      const attempt = { url, bytes, vision, source: strat.source, strategyLabel: strat.label, mediaType };

      if (strat.trusted) {
        console.log(`         ACCEPT (override) ${strat.label}`);
        chosen = attempt;
        chosenSource = strat.source;
        break;
      }

      if (visionSaysWrongCountry(vision, city)) {
        lastReason = vision.unsuitableReason ?? "wrong locale";
        console.log(`         REJECT (wrong-locale) ${strat.label} candidate ${i + 1}: ${vision.unsuitableReason ?? "unsuitable"}`);
        continue;
      }
      const suitable = vision.suitable !== false && vision.suitableForMadridLesson !== false;
      if (suitable) {
        chosen = { ...attempt, mediaType };
        chosenSource = strat.source;
        break;
      }
      lastReason = vision.unsuitableReason ?? "scene mismatch";
      console.log(`         REJECT (scene-mismatch) ${strat.label} candidate ${i + 1}: ${vision.unsuitableReason ?? "unsuitable"}`);
    }
    if (chosen) break;
  }

  if (!chosen) {
    // No suitable image across every strategy. The lesson will be
    // marked "needs review" and skipped — we do NOT accept an off-
    // topic fallback (prior behavior).
    return {
      needsReview: true,
      reason: lastReason ?? "no candidate passed vision check",
      visionTokens,
    };
  }

  const source = chosenSource ?? "unknown";
  const mediaType = chosen.mediaType ?? "image/jpeg";
  if (skipUpload) {
    return {
      url: chosen.url,
      source,
      vision: chosen.vision,
      strategyLabel: chosen.strategyLabel,
      bytes: chosen.bytes,
      mediaType,
      visionTokens,
    };
  }

  const path = storagePathFor(city, orderIndex, mediaType);
  await uploadToStorage({ supabaseUrl, serviceKey, path, bytes: chosen.bytes, contentType: mediaType });
  return {
    url: publicStorageUrl(supabaseUrl, path),
    source,
    vision: chosen.vision,
    strategyLabel: chosen.strategyLabel,
    bytes: chosen.bytes,
    mediaType,
    visionTokens,
  };
}

// ============================================================
// Prompt templates
// ============================================================

const SYSTEM_PROMPT = `You are an expert Spanish-language lesson author for an immersive traveler's course app called Languages Center. You write authentic, culturally accurate lesson content set in Madrid, Spain. You are fluent in Madrileño Spanish (Castilian, ceceo, vosotros where natural).

You always respond with a single JSON object matching the schema the user gives you. Use the EXACT field names given — do not rename them. Never wrap the response in markdown code fences. Never add prose before or after the JSON.`;

// Explicit, example-driven rules for the `hints` arrays — the leak
// validator rejects the whole lesson when a hint contains the English
// translation of the target word (or a direct inflection of it), so
// the prompt has to be unambiguous about what a hint may and may not
// contain.
const HINT_RULES = `HINT RULES — follow EXACTLY on every decodeStep:

NEVER write, in a hint for a decodeStep whose english is <X>:
  • the word <X>, in any form (plural, past tense, -ing, -er) — e.g. if english="Gate" don't write "gate", "gates", "gated", "gating";
  • any content word that appears in <X> — e.g. if english="Boarding pass" don't write "boarding" or "pass";
  • any content word that appears in the gatedExercise.correct answer for that same step;
  • any content word that appears in the endQuiz entries about this same wordOrPhrase.
Function words (the/a/of/to/in/you/have/is/are/at/with/for/from/when/where) and geographic adjectives (Iberian, Spanish, Catalan, Mediterranean) are fine — they're not teachable meanings.

A hint may ONLY lean on these four sources of guidance:
  1. The image itself ("the big word running across the top of the sign").
  2. The sound / pronunciation ("sounds like the English word 'portal'").
  3. The word's roots / cognate family ("shares its root with the Latin 'porta', surfacing in English words like 'portable' and 'portico'").
  4. Situational / scene context ("the first thing you'd scan when the loudspeaker calls your flight group").

BAD example 1 — target "Puerta", english "Gate":
  ❌ "The gate at the airport where you board."     ← contains "gate" (the translation)
BAD example 2 — target "Ración", english "Portion":
  ❌ "A measured portion of tapas to share."         ← contains "portion" (the translation)
GOOD example 1 — target "Puerta", english "Gate":
  ✅ "Shares its root with the English word 'portal' — a threshold travelers step through."
GOOD example 2 — target "Ración", english "Portion":
  ✅ "Sound-cognate of English 'ration' — the measured serving a soldier gets in the field."

Before you emit each hint, scan it: does it contain any word in the step's english field, or any content word in that step's gatedExercise/endQuiz answers? If yes, rewrite it using one of the four allowed sources above.`;

const EXERCISE_SCHEMA = `Each gatedExercise MUST be one of these FOUR shapes, using the EXACT field names shown. EVERY shape MUST include an "explanation" string (1-2 sentences, revealed AFTER the learner answers — for correct answers reinforce the hints; for incorrect names the right answer and ties it back to the image/hints).

CRITICAL RULE for comprehension questions (multiple_choice, tap_word, listening, fill_blank):
  - The QUESTION must show the TARGET-LANGUAGE word or phrase (Spanish, Catalan, French) and ask "what does this mean?" or "what does this sign tell you?" in English.
  - The ANSWER OPTIONS must be ENGLISH. The correct option is the English meaning; the three wrong options are plausible English meanings — ideally other signs or items from the same scene that the learner needs to distinguish between.
  - DO NOT use the inverted pattern "Which of these means 'baggage claim'?" with target-language options. English readers should read the target-language phrase and pick the English meaning, not the other way around.
  - Only "speaking" exercises require the learner to produce the target language.

Shapes:
  Multiple choice:
    { "kind": "multiple_choice", "question": "<TARGET-LANGUAGE word or phrase> — what does this mean?  OR: <TARGET-LANGUAGE word/phrase> — what does this sign tell you?", "correct": "<English meaning>", "wrong": ["<plausible English meaning>", "<plausible English meaning>", "<plausible English meaning>"], "explanation": "<1-2 sentences>" }
  Tap the correct word (RECOGNITION of English meaning): use when the scene has multiple target-language signs/items close in meaning. The LEARNER is shown an English sentence/scenario and taps the ENGLISH option that matches a given target-language word.
    { "kind": "tap_word", "prompt": "<English prompt pointing at the target-language word — e.g. 'The sign says SORTIDA. Tap the English meaning.'>", "correct": "<English meaning>", "distractors": ["<English wrong 1>", "<English wrong 2>", "<English wrong 3>"], "explanation": "<1-2 sentences>" }
  Speaking aloud (production — the ONE kind where the learner outputs target language):
    { "kind": "speaking", "prompt": "<English prompt e.g. 'Say it aloud'>", "expected": "<target-language text the learner must say>", "translation": "<English of the expected>", "explanation": "<1-2 sentences>", "translationCheck": { "options": ["<4 English options>", "<...>", "<...>", "<...>"], "correctIndex": <0-3>, "explanation": "<1-2 sentences>" } }
  Fill in the blank (production of a target-language word — use sparingly; prefer MCQ):
    { "kind": "fill_blank", "prompt": "<Target-language sentence with ______ for the blank>", "correct": "<target-language answer that fills the blank>", "hint": "<optional short English hint — NOT the translation>", "explanation": "<1-2 sentences>" }
Do not use any other kind values. Do not rename question/correct/wrong to prompt/options/answer.`;

const QUIZ_SCHEMA = `Each endQuiz item MUST be one of these four shapes, using the EXACT field names shown. Same comprehension rule as above — comprehension questions SHOW the target-language word/phrase and ANSWER OPTIONS ARE ENGLISH. EVERY item MUST include an "explanation" string.
  { "kind": "multiple_choice", "question": "<TARGET-LANGUAGE word/phrase> — what does it mean?", "correct": "<English meaning>", "wrong": ["<English wrong>", "<English wrong>", "<English wrong>"], "explanation": "<1-2 sentences>" }
  { "kind": "fill_blank", "prompt": "<Target-language sentence with ______ for the blank>", "correct": "<target-language answer>", "hint": "<optional short hint>", "explanation": "<1-2 sentences>" }
  { "kind": "listening", "audio": "<Target-language text the learner will hear via TTS>", "question": "What does the announcer say?  OR  Based on what you heard, what does it mean?", "correct": "<English meaning>", "wrong": ["<English wrong>", "<English wrong>", "<English wrong>"], "explanation": "<1-2 sentences>" }
  { "kind": "speaking", "prompt": "<English prompt>", "expected": "<Target-language to say>", "translation": "<English of expected>", "explanation": "<1-2 sentences>", "translationCheck": { "options": ["<4 English options>", "<...>", "<...>", "<...>"], "correctIndex": <0-3>, "explanation": "<1-2 sentences>" } }

EVERY speaking question (gatedExercise OR endQuiz) MUST carry a translationCheck block — the runner shows it as a follow-up comprehension question after the learner's mic attempt.`;

function buildContextBlock(prior, characters, bilingualContext) {
  const chars = Object.entries(characters).map(([n, c]) => `  - ${n} (${c.role}) [first appears L${c.firstAppearance}]`).join("\n");
  const vocab = prior.recentVocab.length
    ? prior.recentVocab.map((v) => `  - ${v.word} = ${v.english} (introduced L${v.firstLesson})`).join("\n")
    : "  (none yet — this is early in the trip)";
  const recap = prior.priorRecap ?? "(no prior lesson — this is the trip's opening moment)";
  const bilingual = bilingualContext ? `\nBILINGUAL CONTEXT:\n${bilingualContext}\n` : "";
  return `Trip so far — one-sentence recap of the previous lesson to open this one:
${recap}

Recurring locals available:
${chars}

Recent vocab introduced (recycle at least 2 items where natural):
${vocab}
${bilingual}`;
}

// Build an "IMAGE CONTEXT" block that pins Claude's content to what the
// learner will actually see. We feed in the vision analysis of the
// REAL fetched photo (not the planning hint) so the lesson can't drift
// from the image.
function imageContextBlock({ source, vision }) {
  if (!vision) return "";
  const sourceLabel = source === "streetview"
    ? "Google Street View photo (real Madrid location)"
    : "Stock photo";
  const visibleList = (vision.visibleText ?? []).map((w) => `  - ${w}`).join("\n");
  const objectList = (vision.visibleObjects ?? []).map((o) => `  - ${o}`).join("\n");
  return `
IMAGE CONTEXT — this is what the learner is literally looking at (extracted by analyzing the actual photo, not a plan):
  Source:      ${sourceLabel}
  Scene:       ${vision.sceneDescription}
  Visible objects / notable elements:
${objectList || "  (none noted)"}
  VERBATIM text visible in the image (Spanish or multilingual signage, menus, forms, etc.):
${visibleList || "  (no legible text visible — build the lesson around the visible objects / scene)"}

CRITICAL — the lesson MUST be built around THIS specific photo. Every decodeStep must be a word or phrase that is literally visible in the image above or that a traveler would need to understand the scene. buildup.fullEnglish must translate the visible text (not generic travel phrases). Do NOT invent Spanish vocabulary that isn't rooted in what's shown.
`;
}

function visualPrompt({ orderIndex, title, location, type, image, vision, priorCtx, city, characters, bilingualContext }) {
  return `You are writing Lesson ${orderIndex} of a 50-lesson ${city} traveler course.

LESSON META
- Title: "${title}"
- Location: "${location}"
- Type: ${type}  (image-based — the learner sees ONE real photo of this scene and decodes it)

${imageContextBlock({ source: image?.source, vision })}
${buildContextBlock(priorCtx, characters, bilingualContext)}

Write ONE JSON object with EXACTLY this shape:

{
  "scene": "A 1-2 sentence second-person scene-setter that references what the learner sees in the photo.",
  "storyRecap": "One sentence that will open the NEXT lesson.",
  "opening": {
    "kind": "image",
    "fullSignText": "The target-language text visible in the image, formatted for humans (· separators for a sign; line breaks for a menu/document).",
    "imageAlt": "One sentence of accessibility alt text describing the image."
  },
  "decodeSteps": [
    {
      "wordOrPhrase": "Target-language word or short phrase visible in the image. In bilingual Barcelona, label the language in parentheses when a Catalan/Castilian pair is on the sign (e.g. 'Sortida (Catalan)').",
      "phonetic": "[phonetic guide, English-speaker friendly]",
      "english": "English translation (used ONLY at the quiz/buildup reveal; the runner does NOT render this during the decode step)",
      "mnemonic": "One-sentence memory hook. Must NOT contain the English translation word itself.",
      "culturalNote": "Optional one-sentence local tip.",
      "hints": [
        "Hint 1 — a strong clue (sound-alike / English cognate / word-root). MUST NOT contain the English translation of this word.",
        "Hint 2 — a further clue leaning on the image context or grammar (optional; may be omitted).",
        "Hint 3 — one more clue that nearly gives it away but still doesn't state the translation (optional; may be omitted)."
      ],
      "highlight": {
        "kind": "caption",
        "fullText": "The full visible-text string from opening.fullSignText (the whole sign line / caption).",
        "highlightWord": "The exact substring of fullText that this decodeStep's wordOrPhrase corresponds to (case + accents matching so the runner can find it)."
      },
      "gatedExercise": { …see EXERCISE SCHEMA below… }
    }
  ],
  "buildup": {
    "fullEnglish": "The full English translation of the target-language visible in the image.",
    "celebrationMessage": "One warm sentence celebrating that the learner just read authentic target-language from a real photo."
  },
  "endQuiz": [ …see QUIZ SCHEMA below… ]
}

EXERCISE SCHEMA
${EXERCISE_SCHEMA}

QUIZ SCHEMA
${QUIZ_SCHEMA}

${HINT_RULES}

REQUIREMENTS:
- decodeSteps: 5 to 7 items drawn from the IMAGE CONTEXT visible-text list. Vary gatedExercise.kind across steps. NEVER put the same kind twice in a row. Include at least one "speaking" step.
- hints: array of 2-3 strings, each following HINT RULES below EXACTLY.
- highlight: required on every decodeStep (use kind="caption" with fullText = the whole opening.fullSignText and highlightWord = the substring).
- Every gatedExercise and every endQuiz question MUST carry an "explanation" field.
- Early gatedExercise questions should frame themselves as GUESSES ('Based on where this sign sits, what do you think LLEGADAS means?') rather than 'What does X mean?'.
- endQuiz: exactly 5 items covering ONLY vocab from THIS lesson's image. Include at least three different kinds.
- All target-language text must be authentic register for the city. In bilingual Barcelona, teach BOTH Catalan and Castilian when both appear.
- Return only the JSON. No prose, no code fences.`;
}

function audioPrompt({ orderIndex, title, location, type, subject, priorCtx, city, characters, bilingualContext }) {
  return `You are writing Lesson ${orderIndex} of a 50-lesson ${city} traveler course.

LESSON META
- Title: "${title}"
- Location: "${location}"
- Type: ${type}  (audio-based — the learner hears a target-language clip with NO transcript, then decodes it word-by-word)
- Audio subject: ${subject}

${buildContextBlock(priorCtx, characters, bilingualContext)}

Write ONE JSON object with EXACTLY this shape:

{
  "scene": "A 1-2 sentence second-person scene-setter.",
  "storyRecap": "One sentence that will open the NEXT lesson.",
  "opening": {
    "kind": "audio",
    "durationHint": "~15 seconds",
    "script": [
      { "speaker": "Driver" | "Jordi" | "Núria" | "Announcer" | ..., "gender": "male" | "female", "text": "<target-language line>", "pauseAfterMs": 1200 }
    ]
  },
  "decodeSteps": [
    {
      "wordOrPhrase": "Target-language word or short phrase pulled from the script",
      "phonetic": "[phonetic guide]",
      "english": "English translation (used ONLY at the quiz/buildup reveal; the runner does NOT render this during the decode step)",
      "mnemonic": "One-sentence memory hook. Must NOT contain the English translation word.",
      "culturalNote": "Optional one-sentence local tip.",
      "hints": [
        "Hint 1 — a strong clue. MUST NOT contain the English translation.",
        "Hint 2 — further clue (optional).",
        "Hint 3 — near-giveaway without stating the translation (optional)."
      ],
      "audioSnippet": "The exact substring from opening.script[].text that this word/phrase appears in. Required for audio lessons — used to replay that portion and highlight the matching waveform segment.",
      "gatedExercise": { …see EXERCISE SCHEMA below… }
    }
  ],
  "buildup": {
    "fullEnglish": "Full English translation of the whole audio clip.",
    "celebrationMessage": "One warm sentence."
  },
  "endQuiz": [ …see QUIZ SCHEMA below… ]
}

EXERCISE SCHEMA
${EXERCISE_SCHEMA}

QUIZ SCHEMA
${QUIZ_SCHEMA}

${HINT_RULES}

REQUIREMENTS:
- opening.script: 2 to 5 lines totalling 12-25 seconds of speech.
- For overheard lessons where the location fits a recurring character, USE that character as a speaker and keep the voice consistent with the profile.
- decodeSteps: 5 to 7 items, each with an audioSnippet drawn verbatim from opening.script[].text. Vary gatedExercise.kind; never same kind twice in a row; include at least one "speaking" step.
- hints: 2-3 strings per step, each following HINT RULES below EXACTLY.
- Every gatedExercise and every endQuiz question MUST carry an "explanation" field.
- Early exercise questions should frame themselves as GUESSES.
- endQuiz: exactly 5 items. Include at least one "listening" question and at least three different kinds overall.
- All target-language must be authentic register for the city.
- Return only the JSON. No prose, no code fences.`;
}

// ============================================================
// Validation
// ============================================================

const EXERCISE_KINDS = new Set(["multiple_choice", "tap_word", "speaking", "fill_blank"]);
const QUIZ_KINDS = new Set(["multiple_choice", "fill_blank", "listening", "speaking"]);

// Leak detection — we reject a hint ONLY when it contains the exact
// English translation of the target word, or a direct inflection of it
// (plural -s/-es, past -ed, gerund -ing, y→ies). Related words,
// semantic-family synonyms, geographic adjectives, and situational
// context clues are ALL permitted — the hint's whole job is to help
// the learner guess without stating the answer, and that leaves plenty
// of room for sideways clues.
//
// Example — target "Ibérico", english "Iberian":
//   LEAK:     "The word means Iberian pig."           ← "Iberian" (exact)
//   LEAK:     "Iberians use this term for..."         ← "Iberians" (inflection)
//   OK:       "'Ibérico' refers to the Iberian peninsula" ← geographic adjective is ok context

// Common English function words we strip from the english field before
// building leak terms — they're not the teachable meaning.
const ENGLISH_FUNCTION_WORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "at", "or", "and", "is", "are", "am",
  "be", "was", "were", "been", "being", "for", "with", "from", "as", "by", "it", "its",
  "this", "that", "these", "those", "there", "here",
  "i", "you", "your", "yours", "we", "our", "ours", "they", "their", "theirs",
  "he", "she", "his", "her", "hers", "them", "us", "me", "my", "mine",
  "have", "has", "had", "having", "do", "does", "did", "doing",
  "will", "would", "shall", "should", "can", "could", "may", "might", "must",
  "not", "no", "yes", "so", "if", "but", "than", "then",
  "when", "where", "why", "how", "what", "who", "whom", "which",
  "very", "just", "too", "also", "even", "only", "all", "any", "some", "own",
]);

// Geographic/national adjectives — permitted to appear in hints even
// when they are the translation, because they usually surface as a
// scene/situational anchor ("the Iberian peninsula") rather than a
// direct restatement of the meaning.
const GEO_ADJECTIVES = new Set([
  "iberian", "spanish", "castilian", "catalan", "basque", "galician", "andalusian",
  "madrilenian", "madrileno", "madrileño", "catalonian", "portuguese", "french",
  "european", "mediterranean", "atlantic", "european", "latin",
  "italian", "german", "russian", "chinese", "japanese", "british", "american",
]);

// Also used by extractors elsewhere in the file — kept for API
// compatibility. Not referenced by the leak check itself.
const STOPWORDS = ENGLISH_FUNCTION_WORDS;

// Derive a loose "base form" from a word by stripping a common English
// suffix. Not linguistically rigorous — just enough so that we also
// trigger when a hint uses the singular of a plural translation (and
// vice-versa) or a different-tense form.
function baseOf(w) {
  if (w.endsWith("ies") && w.length >= 5) return w.slice(0, -3) + "y";
  if (w.endsWith("sses") && w.length >= 6) return w.slice(0, -2);
  if (w.endsWith("es") && w.length >= 5) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && w.length >= 4) return w.slice(0, -1);
  if (w.endsWith("ing") && w.length >= 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length >= 4) return w.slice(0, -2);
  return w;
}

// Turn an english translation string into the set of leak-trip words.
// Includes each content word AND its base form plus their direct
// inflections (s/es/ed/ing, y→ies). Skips function words and
// geographic adjectives.
function translationLeakTerms(english) {
  if (!english) return [];
  // Strip parentheticals, then anything after an em-dash / en-dash /
  // slash — those are secondary notes / alternate spellings, not
  // the primary meaning.
  let stripped = english.replace(/\([^)]*\)/g, " ");
  stripped = stripped.split(/[—–/]/)[0] ?? stripped;
  const words = stripped
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t && t.length >= 3 && !ENGLISH_FUNCTION_WORDS.has(t) && !GEO_ADJECTIVES.has(t));
  const terms = new Set();
  const addInflections = (w) => {
    if (w.length < 3 || ENGLISH_FUNCTION_WORDS.has(w) || GEO_ADJECTIVES.has(w)) return;
    terms.add(w);
    terms.add(w + "s");
    terms.add(w + "es");
    terms.add(w + "ed");
    terms.add(w + "ing");
    if (w.endsWith("y") && w.length >= 4) terms.add(w.slice(0, -1) + "ies");
    if (w.endsWith("e") && w.length >= 4) {
      terms.add(w.slice(0, -1) + "ed");
      terms.add(w.slice(0, -1) + "ing");
    }
  };
  for (const w of words) {
    addInflections(w);
    const base = baseOf(w);
    if (base !== w) addInflections(base);
  }
  return [...terms];
}

// Legacy name preserved so nothing external needs to change — but the
// implementation is the new, stricter-about-what-counts-as-a-leak one.
function translationTokens(english) { return translationLeakTerms(english); }

// Return { hint, leak } if any hint literally contains the translation
// or a direct inflection of it, else null.
function hintsLeakTranslation(hints, leakTerms) {
  if (!Array.isArray(hints) || leakTerms.length === 0) return null;
  for (const h of hints) {
    const lower = String(h).toLowerCase();
    for (const t of leakTerms) {
      const re = new RegExp(`\\b${t}\\b`, "i");
      if (re.test(lower)) return { hint: h, leak: t };
    }
  }
  return null;
}

function assertShape(v2, mediumExpected) {
  if (!v2 || typeof v2 !== "object") throw new Error("root is not an object");
  if (typeof v2.scene !== "string" || !v2.scene) throw new Error("scene missing");
  if (!v2.opening || typeof v2.opening !== "object") throw new Error("opening missing");
  const kind = v2.opening.kind;
  if (mediumExpected === "image" && kind !== "image") throw new Error(`expected opening.kind='image', got '${kind}'`);
  if (mediumExpected === "audio" && kind !== "audio") throw new Error(`expected opening.kind='audio', got '${kind}'`);
  if (kind === "image") {
    if (!v2.opening.fullSignText) throw new Error("opening.fullSignText missing");
  } else {
    if (!Array.isArray(v2.opening.script) || v2.opening.script.length < 1) throw new Error("opening.script missing");
  }
  if (!Array.isArray(v2.decodeSteps) || v2.decodeSteps.length < 3) throw new Error("decodeSteps missing / too few");
  for (const [i, s] of v2.decodeSteps.entries()) {
    if (!s.wordOrPhrase || !s.english || !s.mnemonic) throw new Error(`decodeSteps[${i}] missing fields (wordOrPhrase/english/mnemonic)`);
    if (!Array.isArray(s.hints) || s.hints.length < 1 || s.hints.length > 3) {
      throw new Error(`decodeSteps[${i}].hints must be an array of 1-3 strings (got ${JSON.stringify(s.hints).slice(0, 40)})`);
    }
    for (const [hi, h] of s.hints.entries()) {
      if (typeof h !== "string" || h.length < 10) {
        throw new Error(`decodeSteps[${i}].hints[${hi}] is empty or too short`);
      }
    }
    const leak = hintsLeakTranslation(s.hints, translationTokens(s.english));
    if (leak) {
      throw new Error(`decodeSteps[${i}].hints leak the translation ("${leak.leak}" found in: "${String(leak.hint).slice(0, 80)}")`);
    }
    if (mediumExpected === "image") {
      if (!s.highlight || typeof s.highlight !== "object") {
        throw new Error(`decodeSteps[${i}].highlight missing (required for image lessons)`);
      }
      if (s.highlight.kind !== "caption" && s.highlight.kind !== "region") {
        throw new Error(`decodeSteps[${i}].highlight.kind must be 'caption' or 'region'`);
      }
      if (s.highlight.kind === "caption" && (!s.highlight.fullText || !s.highlight.highlightWord)) {
        throw new Error(`decodeSteps[${i}].highlight (caption) needs fullText + highlightWord`);
      }
    }
    if (!s.gatedExercise || !EXERCISE_KINDS.has(s.gatedExercise.kind)) throw new Error(`decodeSteps[${i}].gatedExercise invalid`);
    if (!s.gatedExercise.explanation || typeof s.gatedExercise.explanation !== "string") {
      throw new Error(`decodeSteps[${i}].gatedExercise.explanation missing`);
    }
    if (s.gatedExercise.kind === "speaking") {
      const tc = s.gatedExercise.translationCheck;
      if (!tc || typeof tc !== "object") {
        throw new Error(`decodeSteps[${i}].gatedExercise is speaking but has no translationCheck`);
      }
      if (!Array.isArray(tc.options) || tc.options.length !== 4) {
        throw new Error(`decodeSteps[${i}].gatedExercise.translationCheck.options must be an array of 4 English strings`);
      }
      if (typeof tc.correctIndex !== "number" || tc.correctIndex < 0 || tc.correctIndex > 3) {
        throw new Error(`decodeSteps[${i}].gatedExercise.translationCheck.correctIndex must be 0-3`);
      }
      if (!tc.explanation || typeof tc.explanation !== "string") {
        throw new Error(`decodeSteps[${i}].gatedExercise.translationCheck.explanation missing`);
      }
    }
    if (mediumExpected === "audio" && !s.audioSnippet) throw new Error(`decodeSteps[${i}].audioSnippet missing (required for audio)`);
  }
  for (let i = 1; i < v2.decodeSteps.length; i++) {
    if (v2.decodeSteps[i].gatedExercise.kind === v2.decodeSteps[i - 1].gatedExercise.kind) {
      throw new Error(`decodeSteps ${i - 1} and ${i} share exercise kind '${v2.decodeSteps[i].gatedExercise.kind}'`);
    }
  }
  if (!v2.buildup?.fullEnglish) throw new Error("buildup.fullEnglish missing");
  if (!Array.isArray(v2.endQuiz) || v2.endQuiz.length < 3) throw new Error("endQuiz missing / too few");
  for (const [i, q] of v2.endQuiz.entries()) {
    if (!QUIZ_KINDS.has(q.kind)) throw new Error(`endQuiz[${i}].kind invalid: ${q.kind}`);
    if (!q.explanation || typeof q.explanation !== "string") {
      throw new Error(`endQuiz[${i}].explanation missing`);
    }
    if (q.kind === "speaking") {
      const tc = q.translationCheck;
      if (!tc || typeof tc !== "object") {
        throw new Error(`endQuiz[${i}] is speaking but has no translationCheck`);
      }
      if (!Array.isArray(tc.options) || tc.options.length !== 4) {
        throw new Error(`endQuiz[${i}].translationCheck.options must be an array of 4 English strings`);
      }
      if (typeof tc.correctIndex !== "number" || tc.correctIndex < 0 || tc.correctIndex > 3) {
        throw new Error(`endQuiz[${i}].translationCheck.correctIndex must be 0-3`);
      }
      if (!tc.explanation || typeof tc.explanation !== "string") {
        throw new Error(`endQuiz[${i}].translationCheck.explanation missing`);
      }
    }
  }
}

// ============================================================
// Progress log
// ============================================================

async function loadProgress(reset) {
  if (!existsSync(PROGRESS_PATH)) {
    return { started_at: new Date().toISOString(), completed_lessons_v2: {}, vocab_v2: [] };
  }
  let parsed;
  try { parsed = JSON.parse(await readFile(PROGRESS_PATH, "utf-8")); }
  catch { parsed = {}; }
  if (reset) {
    parsed.completed_lessons_v2 = {};
    parsed.vocab_v2 = [];
    parsed.v2_reset_at = new Date().toISOString();
  } else {
    parsed.completed_lessons_v2 = parsed.completed_lessons_v2 ?? {};
    parsed.vocab_v2 = parsed.vocab_v2 ?? [];
  }
  return parsed;
}

async function saveProgress(progress) {
  await mkdir(dirname(PROGRESS_PATH), { recursive: true });
  await writeFile(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

function priorContextFor(progress, city, orderIndex) {
  const prior = Object.values(progress.completed_lessons_v2)
    .filter((e) => e.city === city && e.order < orderIndex)
    .sort((a, b) => b.order - a.order);
  const priorRecap = prior[0]?.storyRecap ?? null;
  const recentVocab = (progress.vocab_v2 ?? [])
    .filter((v) => v.city === city && v.firstLesson < orderIndex)
    .sort((a, b) => b.firstLesson - a.firstLesson)
    .slice(0, 15);
  return { priorRecap, recentVocab };
}

// ============================================================
// Main
// ============================================================

async function main() {
  const flags = parseArgs(process.argv);
  const supabaseUrl = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
  const anonKey = requireEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  const anthropicKey = requireEnv("ANTHROPIC_API_KEY");
  const serviceKey = flags.live ? requireEnv("SUPABASE_SERVICE_ROLE_KEY") : null;
  const unsplashKey = flags.withImages ? (process.env.UNSPLASH_ACCESS_KEY ?? null) : null;
  const mapsKey = flags.withImages ? (process.env.GOOGLE_MAPS_API_KEY ?? null) : null;

  const readClient = makeSupabase({ url: supabaseUrl, key: anonKey });
  const writeClient = flags.live ? makeSupabase({ url: supabaseUrl, key: serviceKey }) : null;

  console.log("Traveler generator v2 — Adventure format");
  console.log(`  mode:    ${flags.dryRun ? "DRY-RUN" : "LIVE"}`);
  console.log(`  images:  ${flags.withImages ? "Unsplash + Street View" : "off"}`);
  console.log(`  city:    ${flags.city}`);
  console.log(`  filter:  ${flags.lesson ? `lesson=${flags.lesson}` : flags.lessons ? `lessons=${flags.lessons.join(",")}` : "(all)"}`);
  console.log(`  resume:  ${flags.resume ? "on" : "off"}${flags.reset ? " (reset)" : ""}`);
  console.log(`  log:     ${PROGRESS_PATH}\n`);

  const courses = await readClient.get(`/traveler_courses?select=id,city,country&city=eq.${encodeURIComponent(flags.city)}`);
  if (!courses.length) { console.error(`City not found: ${flags.city}`); process.exit(1); }
  const course = courses[0];

  const lessons = await readClient.get(
    `/traveler_lessons?traveler_course_id=eq.${course.id}&select=id,title,location_name,lesson_type,order_index,is_premium,xp_reward&order=order_index.asc`,
  );
  const filtered = flags.lessons
    ? lessons.filter((l) => flags.lessons.includes(l.order_index))
    : flags.lesson
    ? lessons.filter((l) => l.order_index === flags.lesson)
    : lessons;

  const cityPlan = CITY_PLANS[course.city];
  if (!cityPlan) {
    console.error(`No lesson plan defined for ${course.city}. Add ${course.city.toUpperCase()}_LESSON_PLAN to CITY_PLANS before running.`);
    process.exit(1);
  }
  const LESSON_PLAN = cityPlan.plan;
  const CHARACTERS = cityPlan.characters;
  const OVERRIDES = cityPlan.overrides ?? {};
  const BILINGUAL = cityPlan.bilingualContext;

  const progress = await loadProgress(flags.reset);
  let processed = 0, succeeded = 0, failed = 0;
  const failures = [];
  // Aggregate per-lesson rows so we can print a summary table + cost
  // line at the end of a dry-run.
  const dryRunRows = [];
  // Claude Sonnet 4.6 pricing (per 1M tokens) — update here if prices
  // change. Used for the dry-run USD estimate.
  const PRICE_INPUT_PER_MTOK = 3;
  const PRICE_OUTPUT_PER_MTOK = 15;
  const costOf = (u) => u
    ? ((u.input ?? 0) * PRICE_INPUT_PER_MTOK + (u.output ?? 0) * PRICE_OUTPUT_PER_MTOK) / 1_000_000
    : 0;

  console.log(`Queued: ${filtered.length} lesson(s) in ${course.city}\n`);

  for (const lesson of filtered) {
    if (flags.limit && processed >= flags.limit) {
      console.log(`\nlimit ${flags.limit} reached, stopping`);
      break;
    }
    const plan = LESSON_PLAN[lesson.order_index];
    if (!plan) { failed++; failures.push({ order: lesson.order_index, title: lesson.title, error: "no plan entry" }); continue; }

    const key = `${course.city}:${lesson.order_index}`;
    if (flags.resume && progress.completed_lessons_v2[key]?.hasContent) {
      console.log(`  skip L${lesson.order_index} ${lesson.title} (already done)`);
      continue;
    }
    processed++;

    const medium = ["audio_announcement", "overheard"].includes(plan.type) ? "audio" : "image";
    const priorCtx = priorContextFor(progress, course.city, lesson.order_index);

    const t0 = Date.now();
    const stamp = new Date().toTimeString().slice(0, 8);
    console.log(`[${stamp}] L${String(lesson.order_index).padStart(2)} ${plan.type.padEnd(19)} ${lesson.title}`);

    try {
      // Resolve the image URL FIRST (for image lessons). Download the
      // bytes and run Claude vision so content is written against the
      // ACTUAL photo, not against a plan hint.
      let imageInfo = null;
      if (flags.withImages && plan.image) {
        imageInfo = await resolveAndStashImage({
          plan,
          override: OVERRIDES[lesson.order_index] ?? null,
          city: course.city, country: course.country, orderIndex: lesson.order_index,
          unsplashKey, mapsKey, anthropicKey,
          supabaseUrl, serviceKey,
          skipUpload: flags.dryRun,
        });
        if (imageInfo?.needsReview) {
          console.log(`         NEEDS-REVIEW L${lesson.order_index}: ${imageInfo.reason?.slice(0, 180) ?? "no suitable image"}`);
          failed++;
          failures.push({
            order: lesson.order_index,
            title: lesson.title,
            error: `needs-review: ${imageInfo.reason ?? "no suitable image"}`,
          });
          const nrVision = imageInfo.visionTokens ?? { input: 0, output: 0 };
          dryRunRows.push({
            order: lesson.order_index,
            title: lesson.title,
            status: "needs-review (no suitable image)",
            imageSource: null,
            imageStrategy: null,
            imageSummary: imageInfo.reason?.slice(0, 80) ?? null,
            tokens: nrVision,
            costUsd: costOf(nrVision),
          });
          continue;
        }
      }

      const userPrompt = medium === "image"
        ? visualPrompt({
            orderIndex: lesson.order_index, title: lesson.title, location: lesson.location_name,
            type: plan.type, image: plan.image, vision: imageInfo?.vision, priorCtx,
            city: course.city, characters: CHARACTERS, bilingualContext: BILINGUAL,
          })
        : audioPrompt({
            orderIndex: lesson.order_index, title: lesson.title, location: lesson.location_name,
            type: plan.type,
            subject: lesson.title,
            priorCtx,
            city: course.city, characters: CHARACTERS, bilingualContext: BILINGUAL,
          });

      // Try up to 4 attempts (initial + 3 retries). Each retry gets
      // the previous validation error as a direct nudge so Claude can
      // fix the specific field that tripped. Many of the recurring
      // failures are hint-leaks on edge-case words (proper nouns with
      // parenthetical metadata, near-cognates) that clear on retry.
      let v2 = null, usage = null, lastErr = null;
      let currentPrompt = userPrompt;
      // Track consecutive leak failures on the same step index. If a
      // step trips the leak check 2 attempts in a row, we tell Claude
      // to DROP that step entirely rather than endlessly spin.
      const consecutiveLeakByStep = {};
      const stepsToDrop = new Set();
      const MAX_ATTEMPTS = 5;
      const LEAK_RE = /decodeSteps\[(\d+)\]\.hints leak the translation/;
      let lastLeakStep = -1;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const r = await callClaude({
          apiKey: anthropicKey,
          systemPrompt: SYSTEM_PROMPT,
          userPrompt: currentPrompt,
          // Bilingual lessons with hints + explanations + translationCheck
          // on every speaking exercise need ~7-8k tokens; truncation
          // mid-array below that threshold shows up as a parse error.
          maxTokens: 8000,
        });
        usage = r.usage;
        let candidate;
        try {
          candidate = extractJson(r.text);
        } catch (parseErr) {
          lastErr = parseErr;
          // Truncation detector: parse error at a position near the end
          // of the raw text, or an unterminated string/array. Ask
          // Claude to emit a SHORTER response — trim hints to 2 and
          // drop optional culturalNote fields.
          const looksTruncated =
            /unterminated|unexpected end|Expected '[,\]}]'/i.test(parseErr.message) &&
            parseErr.message.includes("position");
          const hint = looksTruncated
            ? `Your previous response was TRUNCATED (ran out of tokens) — the JSON ended mid-array. Regenerate with LESS text: use exactly 2 hints per decodeStep (not 3), OMIT optional culturalNote fields, and keep all explanations under 25 words. Return ONLY the JSON, no prose, no code fences.`
            : `Your previous response could not be parsed as JSON (${parseErr.message}). Return ONLY the JSON object, no prose, no code fences.`;
          console.log(`         RETRY    parse attempt ${attempt}: ${parseErr.message.slice(0, 120)}${looksTruncated ? " [truncation]" : ""}`);
          currentPrompt = `${userPrompt}\n\n${hint}`;
          continue;
        }
        try {
          assertShape(candidate, medium);
          v2 = candidate;
          break;
        } catch (validationErr) {
          lastErr = validationErr;
          console.log(`         RETRY    validation attempt ${attempt}: ${validationErr.message.slice(0, 160)}`);
          // Did this fail the leak check on a specific decode step?
          const match = LEAK_RE.exec(validationErr.message);
          if (match) {
            const stepIdx = parseInt(match[1], 10);
            consecutiveLeakByStep[stepIdx] = (stepIdx === lastLeakStep)
              ? (consecutiveLeakByStep[stepIdx] ?? 0) + 1
              : 1;
            lastLeakStep = stepIdx;
            if (consecutiveLeakByStep[stepIdx] >= 2) {
              stepsToDrop.add(stepIdx);
              console.log(`         DROP     decodeSteps[${stepIdx}] after 2 consecutive leak failures`);
            }
          } else {
            lastLeakStep = -1;
          }
          // Build nudge. If we've decided to drop any steps, tell
          // Claude to not include those words at all.
          const dropHint = stepsToDrop.size > 0
            ? `\n\nIMPORTANT: Previous attempts kept leaking the translation for the words at decodeSteps[${[...stepsToDrop].join(", ")}]. Do NOT include any decodeStep for those word positions — SKIP them entirely. Reduce to decodeSteps.length = ${Math.max(3, 7 - stepsToDrop.size)} and choose different vocabulary words from the visible-text list.`
            : "";
          currentPrompt = `${userPrompt}\n\nYour previous response failed validation with: "${validationErr.message}". Regenerate the WHOLE JSON object, fixing that specific issue while keeping the same lesson framing. Pay particular attention to the CRITICAL rules about hint leaks (never contain the English translation as a whole word) and the Spanish→English comprehension-question pattern (show the TARGET-LANGUAGE word/phrase in the question; put ENGLISH options in the answers).${dropHint}`;
        }
      }
      if (!v2) {
        if (flags.verbose || flags.dryRun) {
          console.error("--- all validation attempts failed; last error: ---");
          console.error(lastErr?.message);
        }
        // Mark this lesson "needs review" rather than throwing — the
        // runner continues with the next lesson.
        console.log(`         NEEDS-REVIEW L${lesson.order_index}: ${lastErr?.message?.slice(0, 180) ?? "generation failed"}`);
        failed++;
        failures.push({
          order: lesson.order_index,
          title: lesson.title,
          error: `needs-review: ${lastErr?.message ?? "generation failed"}`,
        });
        const nrGen = {
          input: usage?.input_tokens ?? 0,
          output: usage?.output_tokens ?? 0,
        };
        const nrVision = imageInfo?.visionTokens ?? { input: 0, output: 0 };
        const nrTotal = { input: nrGen.input + nrVision.input, output: nrGen.output + nrVision.output };
        dryRunRows.push({
          order: lesson.order_index,
          title: lesson.title,
          status: "needs-review (validation failed)",
          imageSource: imageInfo?.source ?? null,
          imageStrategy: imageInfo?.strategyLabel ?? null,
          imageSummary: imageInfo?.vision?.sceneDescription?.slice(0, 80) ?? null,
          tokens: nrTotal,
          costUsd: costOf(nrTotal),
        });
        if (flags.sleepMs > 0) await new Promise((r) => setTimeout(r, flags.sleepMs));
        continue;
      }

      v2.type = plan.type;
      v2.medium = medium;

      // Pin the image URL + provenance badge onto the lesson. The
      // runner reads `opening.imageSource === "streetview"` to toggle
      // the "📍 Real Madrid street view" badge.
      if (imageInfo) {
        if (medium === "image") {
          v2.opening.imageUrl = imageInfo.url;
          v2.opening.imageSource = imageInfo.source;
        }
      }

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      const shortSummary = medium === "image"
        ? `text="${(v2.opening.fullSignText ?? "").slice(0, 60)}..."  ${v2.decodeSteps.length} steps${imageInfo ? `  img=${imageInfo.source}` : ""}`
        : `${v2.opening.script.length} lines  ${v2.decodeSteps.length} decode`;

      // In dry-run with --preview-dir, write the resolved image bytes
      // to disk so the user can inspect what the generator actually
      // picked (useful for the rendered documents in particular).
      let previewPath = null;
      if (flags.dryRun && flags.previewDir && imageInfo?.bytes) {
        await mkdir(flags.previewDir, { recursive: true });
        const ext = imageInfo.mediaType === "image/png" ? "png"
          : imageInfo.mediaType === "image/webp" ? "webp" : "jpg";
        previewPath = resolve(flags.previewDir, `L${lesson.order_index}.${ext}`);
        await writeFile(previewPath, imageInfo.bytes);
      }

      const genTokens = { input: usage?.input_tokens ?? 0, output: usage?.output_tokens ?? 0 };
      const visionTokens = imageInfo?.visionTokens ?? { input: 0, output: 0 };
      const totalTokens = {
        input: genTokens.input + visionTokens.input,
        output: genTokens.output + visionTokens.output,
      };
      const lessonCostUsd = costOf(totalTokens);

      if (flags.dryRun) {
        console.log(
          `         DRY-RUN  ${elapsed}s  ${shortSummary}` +
          `  gen_in=${genTokens.input} gen_out=${genTokens.output}` +
          `  vis_in=${visionTokens.input} vis_out=${visionTokens.output}` +
          `  cost=$${lessonCostUsd.toFixed(4)}`
        );
        if (previewPath) console.log(`         PREVIEW  ${previewPath}`);
        if (imageInfo?.vision) {
          console.log(`         VISION   ${imageInfo.vision.sceneDescription}`);
          if (imageInfo.vision.visibleText?.length) {
            console.log(`         V-TEXT   ${imageInfo.vision.visibleText.join(" · ").slice(0, 200)}`);
          }
          if (imageInfo.vision.suitableForMadridLesson === false) {
            console.log(`         ⚠ UNSUITABLE: ${imageInfo.vision.unsuitableReason}`);
          }
        }
        if (flags.verbose) console.log(JSON.stringify(v2, null, 2));
      } else {
        const row = {
          traveler_lesson_id: lesson.id,
          content_type: "v2_lesson",
          content_order: 1,
          image_url: imageInfo?.url ?? null,
          image_alt: medium === "image" ? v2.opening.imageAlt : null,
          explanation_text: v2.storyRecap ?? null,
          dialogue_lines: medium === "audio" ? v2.opening.script : [],
          quiz_questions: v2.endQuiz,
          data: v2,
        };
        // SAFE REPLACE — generate + validate (and, for image lessons,
        // upload the new photo) BEFORE we touch the DB row. Then
        // PATCH the existing v2_lesson row in place when one exists
        // (atomic update — no delete-then-insert window during which
        // the lesson would appear missing in the runner); INSERT only
        // when there is no existing v2 row yet. If a lesson fails
        // anywhere above this block, we `continue` and the existing
        // row is left untouched.
        const existing = await writeClient.get(
          `/traveler_lesson_content?traveler_lesson_id=eq.${lesson.id}` +
          `&content_type=eq.v2_lesson&select=id&order=content_order.asc`,
        );
        if (existing.length > 0) {
          await writeClient.patch(`/traveler_lesson_content?id=eq.${existing[0].id}`, row);
          // Clean up any accidental duplicate v2_lesson rows for the
          // same lesson — only the first (just-patched) survives.
          for (let i = 1; i < existing.length; i++) {
            await writeClient.delete(`/traveler_lesson_content?id=eq.${existing[i].id}`);
          }
          console.log(`         REPLACED ${elapsed}s  ${shortSummary}  cost=$${lessonCostUsd.toFixed(4)}`);
        } else {
          await writeClient.post(`/traveler_lesson_content`, [row]);
          console.log(`         WROTE    ${elapsed}s  ${shortSummary}  cost=$${lessonCostUsd.toFixed(4)}`);
        }
      }

      dryRunRows.push({
        order: lesson.order_index,
        title: lesson.title,
        status: "passed",
        imageSource: imageInfo?.source ?? null,
        imageStrategy: imageInfo?.strategyLabel ?? null,
        imageSummary: imageInfo?.vision?.sceneDescription?.slice(0, 80) ?? null,
        tokens: totalTokens,
        costUsd: lessonCostUsd,
      });

      progress.completed_lessons_v2[key] = {
        city: course.city,
        order: lesson.order_index,
        title: lesson.title,
        location: lesson.location_name,
        type: plan.type,
        medium,
        hasContent: !flags.dryRun,
        hasImage: !!imageInfo,
        imageSource: imageInfo?.source ?? null,
        storyRecap: v2.storyRecap,
        timestamp: new Date().toISOString(),
      };
      for (const s of v2.decodeSteps) {
        progress.vocab_v2.push({
          city: course.city,
          firstLesson: lesson.order_index,
          word: s.wordOrPhrase,
          english: s.english,
        });
      }
      await saveProgress(progress);
      succeeded++;
    } catch (err) {
      failed++;
      failures.push({ order: lesson.order_index, title: lesson.title, error: err.message });
      console.error(`         FAILED   ${err.message.slice(0, 300)}`);
    }

    if (flags.sleepMs > 0) await new Promise((r) => setTimeout(r, flags.sleepMs));
  }

  console.log("\n" + "=".repeat(60));
  console.log(`Done. processed=${processed} succeeded=${succeeded} failed=${failed}`);
  if (dryRunRows.length > 0) {
    const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
    const totalCost = dryRunRows.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    const totalIn = dryRunRows.reduce((s, r) => s + (r.tokens?.input ?? 0), 0);
    const totalOut = dryRunRows.reduce((s, r) => s + (r.tokens?.output ?? 0), 0);
    console.log("\nPer-lesson summary:");
    console.log(`  ${pad("L##", 4)} ${pad("status", 34)} ${pad("img source", 11)} ${pad("image scene", 60)} ${pad("cost", 8)}`);
    for (const r of dryRunRows.sort((a, b) => a.order - b.order)) {
      console.log(
        `  ${pad("L" + r.order, 4)} ${pad(r.status, 34)} ${pad(r.imageSource ?? "—", 11)} ${pad(r.imageSummary ?? "—", 60)} $${(r.costUsd ?? 0).toFixed(4)}`,
      );
    }
    console.log(`  TOTAL tokens in=${totalIn} out=${totalOut}  est. cost $${totalCost.toFixed(4)} (Claude Sonnet 4.6 @ $${PRICE_INPUT_PER_MTOK}/$${PRICE_OUTPUT_PER_MTOK} per MTok)`);
  }
  if (failures.length) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  L${f.order} ${f.title} — ${f.error.slice(0, 200)}`);
  }
  console.log(`Progress log: ${PROGRESS_PATH}`);
  await closeRenderBrowser();
}

main().catch(async (err) => {
  console.error("Fatal:", err);
  await closeRenderBrowser();
  process.exit(1);
});
