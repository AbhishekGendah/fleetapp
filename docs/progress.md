# Progress

## Done

- Design docs and rulebook.
- Monorepo skeleton.
- Neon dev database (Sydney) with `web_app_role` and `admin_app_role`
  (NOBYPASSRLS).
- Both apps live on Vercel (Sydney):
  - Operator app: fleet.altusglobalsolutions.com.au
  - Admin app: fleet-admin.altusglobalsolutions.com.au
  - Health checks passing on both.
- Commit identity and no-attribution hooks.
- Phase 1a slice 1 — tenancy foundation:
  - Tables: operators, users, admin_users, activity_log.
  - Row-level security enabled AND forced on every table, with
    per-role policies and grants. No role can delete anything, and an
    Operator cannot change its own Stripe or subscription status.
  - activity_log is append-only, enforced by a database trigger as
    well as by withheld grants.
  - `withTenant()` sets the Operator for one transaction only.
  - Migrations run automatically on every push to main, using the
    `DATABASE_MIGRATION_URL` GitHub secret. Applied to the dev
    database: all four tables are live.
  - Tests against a real Postgres: Operator A cannot read Operator
    B's data, and a structural check fails the build if a future
    table is added without tenant scoping.
- Phase 1a slice 2 — admin login:
  - Email, password and an authenticator code, required on every
    sign-in. No "remember this device" for Admins.
  - A third database role, `admin_auth_role`, used only by the login
    system. The role the rest of the admin app runs on is granted
    nothing on the credential tables.
  - `create-first-admin` command: run by hand, refuses to run twice.
  - Separate append-only Admin audit trail.
  - Tests sign in for real against a Postgres with the real
    migrations applied.
  - Deployed: `admin_auth_role` created in Neon, the three settings
    added in Vercel, migration 0001 applied to the dev database.

- First Admin created on the dev database
  (abhishek.gendah@altusglobalsolutions.com.au). Fixed two bugs in the
  command on the way: it needed the app's DATABASE_URL just to load, and
  it exited silently when the password was piped in.
- Abhi signed in, enrolled an authenticator app and saved the password
  and recovery codes in Bitwarden ("Fleet Admin (dev)").

- Phase 1a slice 3 — Operators and invites (plan:
  docs/plans/slice-3-operators-and-invites.md):
  - Admin can create an Operator (with its User), list Operators, resend
    an invite, suspend and reactivate. Every action is in the Operator's
    activity log.
  - Invite links expire after 7 days; only a fingerprint is stored.
    Resend cancels the old link.
  - New `packages/email`: one sending interface, React Email templates.
    Emails go to a test inbox page in admin while
    `EMAIL_TRANSPORT=dev_outbox`.
  - Migration 0002: `operator_invites`, `dev_email_outbox`,
    `operators.suspended_at`. The Operator app's role can't read invites
    or the inbox, and can't lift its own suspension.
  - New admin settings: `APP_URL`, `EMAIL_TRANSPORT`, `EMAIL_FROM`.
  - Deployed: settings added in Vercel, migration 0002 applied to the dev
    database. Abhi tested create, resend, suspend and reactivate on the
    live dev site.

- Phase 1a slice 4, part 4a — Operator sign-in (plan:
  docs/plans/slice-4-operator-sign-in.md):
  - Invited Users accept their invite (password, authenticator, recovery
    codes) and sign in, with "remember this device for 14 days".
  - A fourth database role, `web_auth_role`, for the Operator login only.
    Migration 0003 adds the User login tables (with `operator_id` filled
    by a trigger) and narrows both app roles' rights on `users`.
  - 5 wrong passwords lock a login for 15 minutes, in BOTH apps (the
    admin login had no real limit before).
  - Suspended Operators' Users are refused at sign-in and stopped on
    their next click.
  - Admin sign-in now accepts a recovery code (it had no way to before).
  - Admin Operator list shows last sign-in.
  - Deployed: `web_auth_role` created in Neon (password rotated after it
    showed in a screenshot), three settings added to `fleetapp-web`,
    migration 0003 applied. Abhi tested accepting an invite, sign-in,
    remember-this-device, suspend and reactivate on the live dev site.

- Phase 1a slice 4, part 4b:
  - Forgot password: emailed link, 1 hour, single use, stored only as a
    fingerprint. Signs out every other session and lifts a lockout; never
    skips the authenticator. Same answer whether or not the email exists.
    It also forgets every "remembered" device, so the next sign-in
    anywhere needs the authenticator code (Abhi's suggestion).
  - New-device email: a sign-in from a browser the User has not used
    before emails them the device and time (Operator's timezone). Migration
    0004 adds `user_known_devices` (cookie fingerprints only).
  - Shared email layout and `createEmailSender` for both apps.
  - Fixed after Abhi's testing: a click before a page finished loading did
    nothing, and on sign-in pages could have put the email and password in
    the address bar. Browser-handled forms now post, and their buttons stay
    disabled until the page is ready (`ClientForm` in packages/ui).

- Phase 1a slice 5 — placeholder dashboard:
  - Header with business name and sign-out, a greeting by the Operator's
    own clock, and the setup checklist with progress.
  - Checklist steps are worked out from the Operator's records, never
    stored as ticks. Business details counts as done once legal name,
    ABN, address, phone and email are all filled in; Stripe once charges
    are enabled. Contract and cars/Renters steps wait for their phases.
  - Checked at 375px and desktop width.

**Phase 1a is complete.**

- Phase 1b slice 1 — look and feel (plan: docs/plans/phase-1b.md):
  - PintoFleet brand file (`packages/ui/src/brand.ts`): name and colours
    from the PintoTech emblem (navy `#0D3747`, teal `#167884`, cyan
    `#2FA7B4` for decoration), amber for attention; a test keeps it in
    step with `theme.css`. Manrope throughout. Logo: the emblem plus a
    drawn PINTOFLEET wordmark (PintoTech letters; F and L built from its
    E). The emblem is also the browser-tab icon.
  - Authenticator codes are typed into six boxes and checked on the last
    digit (shared `CodeInput` in packages/ui).
  - Operator app shell: bottom tab bar on phones, sidebar from tablet
    width; Home and Settings (Settings is a placeholder until slice 2).
  - Sign-in style pages share one frame with the logo; admin carries an
    "Admin" label. Emails use the brand name and colour.

- Phase 1b slice 2 — Operator settings:
  - Business details form in Settings (ABN checksum, GST date rules,
    postcode-state warning, every Australian timezone). Each save logs
    before/after of what changed. The checklist step links to it.
  - `operator_settings` (migration 0005): one validated document per
    Operator, defaults in code, version per save, frozen snapshot for
    rentals. The schema is empty until a feature needs a setting; loading
    and saving arrive with the first real setting (Phase 2).
  - Business details form checks as you go: each box is checked when you
    leave it, then with every key, by the same rules the server uses on
    save. ABN, phone and postcode format as you type and stop at their
    length (phone: mobiles, landlines in brackets, 1300/1800/13, +61
    turned into 0). Phones are stored in that format. Save with a problem
    goes to the first one and sends nothing. Fixes the GST tick showing
    unticked after a refused save.
  - Address lookup on the street address box: suggestions from Google
    as you type (Australia only, signed-in Users only, called from our
    server). Picking one fills street, suburb, state and postcode; every
    box stays editable, and if Google is down or capped it is a plain box.
    Suggestions favour the chosen state (else the timezone's state);
    the app then lists that state's suggestions first itself, as
    Google treats the state as a hint only. Interstate ones follow.
  - Legal name, ABN, street, suburb, state, postcode, phone and email are
    now required (trading name, address line 2 and GST date stay
    optional). Same set as the setup checklist step. Columns stay nullable
    in the database: no migration.
- Clean-up after slice 2 (repo-wide review):
  - Every required field has a red asterisk (shared `FormField` and
    `RequiredFieldsNote` in packages/ui); rule 28 in CLAUDE.md makes it
    the standard for every form.
  - Logs hold only the kind of error, never its message (a database
    error's message can quote personal data). `describeErrorForLog`.
  - Shared in core instead of copied: required business details, form
    text rules, digits, time units, locale, Operator display name, URL
    joining. Admin has a paths module; no hardcoded page paths.
  - Dead code and misplaced dependencies removed; stale docs fixed.
  - Approved follow-up (sign-in and history): Admin emails stored
    lower-cased; one set of login rules in `@fleetapp/auth/login-policy`
    (password length, lockouts, recovery codes, new-password schema,
    checked as you type on the invite and reset pages); one
    `recordActivity` in `@fleetapp/db/activity`; one `getAccountAccess`.
  - Lint now enforces the standards: no `any`, no empty catch, no stray
    console output, explicit return types on exported functions in `.ts`
    files (React components in `.tsx` are left to inference).
- Leaked passwords warned about, not refused (Abhi's decision): every new
  password (invite, reset, first Admin) is checked against Have I Been
  Pwned by its fingerprint's first 5 characters. A leaked one shows an
  amber warning and "Use this password anyway"; pressing it again keeps
  it. If the service is down, no warning is shown.
- Keeping one standard: the linter refuses raw buttons, boxes, dropdowns,
  labels and tables in the apps (rule 29); a Components page in admin
  shows every shared piece; CI fails on copy-pasted code (`pnpm
duplicates`, rule 30). Sign-in browser code, sign-out, the health
  check and the shared settings checks now live in one place each.
- Phase 1b slice 3a, file storage: AWS account (Altus, Paid plan, $10
  budget alert), buckets `altus-fleetapp-dev-files` and
  `altus-fleetapp-dev-identity` in Sydney (private, versioned, deleted
  copies kept 30 days, uploads only from the dev site), app login
  `fleetapp-web-dev` limited to the two buckets (key in Bitwarden and
  Vercel). `files` table (migration 0006) under forced row-level
  security; admin reads sizes only. Upload: server-issued 10-minute
  permission for one address, then a first-bytes check. Logo upload in
  Settings, shown in the header; one logo in use per Operator. Admin
  Operator list shows storage used. Shared ImageUpload in the catalogue.
- Phase 1b slice 3b, daily file clean-up: Vercel's scheduler calls
  `/api/cron/file-housekeeping` at 3am Perth with `CRON_SECRET`. It purges
  files deleted over 30 days ago and uploads unfinished after 24 hours,
  one Operator at a time with its tenant context set; it finds them
  through `app.operators_with_file_housekeeping_due` (migration 0007),
  which returns Operator IDs only. Purged records stay; each removal is
  logged as done by the system.
- Phase 1b slice 4, the shared list: `DataList` in packages/ui (table on
  a wide screen, cards on a phone, sort by heading, search, filters,
  pages of 25, CSV and Excel export of everything matching) from one
  column definition; the rules are pure functions in core
  (`list-query`, `spreadsheet-cells`, `@fleetapp/core/spreadsheet`).
  Export cells that look like formulas are made plain text. The admin
  Operator list uses it; it still loads all Operators from the database
  and pages on the server, fine at this size, to move to database
  paging when lists grow (Phase 2's lists page in the database).
- Session timeouts (approved): Users signed out after 7 days without use
  and at 30 days at most; Admins after 30 minutes without use and at 8
  hours at most. The hard limit ends the sign-in for good and the sign-in
  page says why. Numbers in `@fleetapp/auth/login-policy`.
  - CI had been failing since the logo went in (the svg types were only
    found after a Next build); fixed, CI green again.
- Installable Operator app (a "web app" on the home screen, no app
  store): manifest from the brand file, home-screen icons made from the
  emblem (`apps/web/public/app-icons`, `src/app/apple-icon.png`), opens
  full screen with no browser bars. A dismissible guide on the dashboard
  (`InstallAppHint` in packages/ui, in the catalogue): an Install button
  on Android, the Share → Add to Home Screen steps on iPhone, hidden on
  desktops and once added. Offline use comes with the handover checklist
  (rule 25), not now.

- Phase 2 approved (docs/plans/phase-2.md). Step 1, cars:
  - Tables `vehicles` and `odometer_readings` (migration 0008), RLS
    forced, Operator-only; admin has no access. One rego per state per
    Operator and one VIN per Operator (archived cars excepted). Readings
    are never changed: one entered by mistake is withdrawn. A reading
    always points at a car of its own Operator (two-column link).
  - Screens: Cars in the menu; list (search every word, status filter,
    archived cars on request, sort, pages of 25 from the database,
    CSV/Excel); add and edit form with live checks; car page with
    Details, Odometer and History tabs; status (in service and off road
    need a reason and return date); archive and restore.
  - Make and model suggest from a built-in list of cars sold in
    Australia (`packages/core/src/vehicle-models.ts`); anything else can
    be typed, with a "check the spelling" warning.
  - New shared pieces: searchable box (also used by the address lookup),
    badge, tabs, form section, state options, and one form helper that
    every form uses for live checks and sending.
  - Shared list rules now separate what a list shows from how it is
    searched, so the same list screen works in memory (admin Operators,
    which stays in memory: dozens of rows, status worked out from several
    tables) or in the database (cars).

- Step 1 follow-ups from Abhi's testing: rego is typed in capitals,
  letters and numbers only, at most 9 characters (no per-state format:
  personalised plates allow almost anything); Tab in any suggestion box
  takes the highlighted or top suggestion; adding a car asks for the
  odometer reading, saved as its first reading in the same step.

- Test checklist for Abhi: Google Sheet "Fleet app test checklist"
  (https://docs.google.com/spreadsheets/d/14exg-PBoMuTjVoc0QTXK6mgYSEfB0dSaty7yG1fqjbk/edit),
  116 rows covering both apps as built so far (A- admin site, O- Operator
  app), with a Result drop-down, notes, and a Summary tab listing every
  Issue and "Could be better". Kept up to date with every change
  (CLAUDE.md, How to work).
  - Fixed (row A-24): the admin New Operator form now checks each box as
    you type with the shared form helper, like every other form.

- Phase 2 step 2 plan approved (docs/plans/phase-2-step-2.md). 2a built:
  - Tables `vehicle_registrations`, `insurance_policies`,
    `insurance_policy_vehicles` (migration 0009): forced RLS, two-column
    links so nothing can point at another Operator's car or policy, no
    deletes, no admin access, GST at most a tenth (checked by the
    database too).
  - Money: `packages/core/src/money.ts` (typed dollars to cents, GST of a
    tenth, limits), tested. Calendar dates and "today in the Operator's
    timezone" in `calendar-dates.ts`, expiry badges in `expiry.ts`.
  - Screens: car page tab "Rego & insurance" (renewals, policies the car
    is on, add insurance for this car, put on an existing policy); Cars →
    Insurance (list, add a fleet policy with tick boxes, policy page with
    cars, edit, archive, history); car list Rego and Insurance columns
    with Due soon / Expired badges; Settings → Cars "Due soon" days
    (first real Operator setting, stored in operator_settings).
  - Fixed a bug found while building: the car list's Odometer column
    showed "Not recorded" for every car (a sub-query matched the wrong
    table's id). All such sub-queries now name their tables in full
    (`packages/db/src/qualified.ts`); a test guards it.
  - Shared along the way: one helper for logging a User's change, one for
    running a change and refreshing pages, the result message and action
    button pieces moved to `apps/web/src/components`, one history card,
    and `fieldErrorsOf` so every form checks the same short way.
  - Rego papers and insurance certificates attach in 2c, with the upload
    piece.

- Car models list moved to the database and onto the admin site (Abhi's
  request, approved): tables `vehicle_makes` and `vehicle_models` (migration
  0010, seeded from the list that was in the code, with a few nicknames).
  Admin: Car models (makes, models, add several one per line, rename,
  nicknames, hide/show, all in the admin activity log, which gained
  entity and before/after columns) and Typed by Operators (one line per
  car not in the list, Fix this car / Add to list and fix). Operators'
  car forms load the list fresh each time, so changes apply at once.
  - Smart matching (`packages/core/src/name-matching.ts`): spacing,
    capitals, dashes and dots ignored ("sea lion 6" saves as "Sealion 6"),
    nicknames ("Prado", "Merc", "VW"), near misses suggested but never
    saved without a tap ("corrola" → Corolla, with "Did you mean").
  - The admin app still cannot read cars; two narrow database functions
    (`app.vehicles_not_in_catalogue`, `app.correct_vehicle_make_model`)
    are its only way in, and they show or change make and model only.
  - Shared pieces moved to packages/ui: result message, action button,
    choose-and-apply, plus a new Textarea; the car list loader moved to
    packages/db.

- Fixes from Abhi's admin testing: sign-in reads the boxes when sent, so a
  login filled in by the browser (Firefox) is no longer refused and cleared;
  the button says Sign in (both apps); the code boxes' cursor blinks; Car
  models' add forms sit above the lists. Admin "remember this device" left
  off on purpose (Admins reach every Operator).
- **Admin sign-in time limits relaxed while testing** (Abhi's request): two
  weeks idle and 30 days at most, instead of 30 minutes and 8 hours. Must be
  restored before launch, with a full security review: see
  docs/launch-checklist.md, which now gathers every before-launch item.

- Roadmap brought up to date (docs/roadmap.md): status of every phase and
  what was added or moved along the way. Abhi confirmed no "remember this
  device" for Admins.

- GST on rego and insurance forms: hidden entirely for an Operator not
  registered for GST (Settings). Rego's GST box starts empty with a hint to
  copy the figure from the renewal notice (only the injury-insurance part
  has GST, per WA Transport); insurance still prefills a tenth. A policy
  saved earlier with GST keeps showing it when edited.

- **Phase 2 step 2b — purchase, sale and other costs** (plan:
  docs/plans/phase-2-step-2.md):
  - Costs tab on the car page: purchase (dealer or private seller, seller's
    details, odometer at purchase as a reading), other costs (refurb,
    repair, other; Remove), sale (handover time on the Operator's clock,
    buyer's details, transfer lodged date and reference), and totals with
    the difference excluding GST.
  - Saving a sale sets the car to Sold and offers Archive; Cancel this sale
    puts it back to Available. An amber "Transfer not lodged yet" note
    shows until the lodged date is in.
  - Migration 0011: `vehicle_purchases` (one per car), `vehicle_sales` (one
    not cancelled per car), `vehicle_costs`; forced row-level security, no
    deletes, no admin access, GST never above a tenth and none on a private
    purchase, all checked in the database too.
  - Buyers' and sellers' details never go into the history's values: it
    says "Buyer's phone changed" only.
  - Shared pieces: local time to UTC (daylight saving tested), shared phone
    rule, shared date and GST rules, a small form frame for car forms.
  - Moved to 2c: uploading transfer papers and receipts.

- Fixes from Abhi's car testing (built): add forms empty once saved (no
  double adds) and use one shared form frame; amounts show $ and commas as
  you type (new shared money box in packages/ui); kilometres get commas;
  VIN, policy numbers, licence numbers and references in capitals; year and
  seats digits only; History renamed Log; cost Kind renamed Type. New rule
  31 in CLAUDE.md: every field gets its proper format.
- Car testing changes (plan: docs/plans/car-testing-changes.md), built:
  - Rego terms Monthly (direct debit), 3, 6, 9 and 12 months.
  - Insurance premium has Paid: Yearly, Monthly or Fortnightly; the amount
    is one payment ("$137.50 monthly"). Existing policies are Yearly.
  - Cost types Servicing, Repair, Refurb, Other.
  - Lower odometer readings refused unless "The odometer was replaced" is
    ticked, which the log records.
  - Add and Edit forms on a car's tabs open in pop-ups (new shared
    FormDialog in packages/ui and the catalogue); a plain save closes them.
  - Migration 0012: payment_frequency column, wider rego term check, the
    new cost type.

- Rego direct debit and automatic expiry (built): a monthly direct debit
  has no expiry, shows a green "Direct debit" badge, never goes Due soon,
  and stops when a fixed term is added or with "Stop direct debit" (a date).
  Choosing a term fills in Expires as the current expiry plus the term (from
  today if there is none); a typed date is kept. Migration 0013: expiry may
  be empty only for a direct debit (checked by the database), plus
  `direct_debit_stopped_on`; monthly rows saved earlier had their expiry
  cleared. The sale form reminds to cancel the direct debit in DoTDirect.

- Duplicates and overlaps (plan: docs/plans/car-testing-changes.md): same
  rego renewal and a second running direct debit refused (with database
  rules, migration 0014, which first cleaned existing test data); direct
  debit take-over noted; same policy number with overlapping dates refused
  with a link to it; overlapping cover saved with a warning.

- **Phase 2 step 2c, part 1 — car photos and documents** (plan:
  docs/plans/phase-2-step-2.md):
  - Photos tab: add several at once from camera or gallery, each shrunk on
    the phone (about 1600px, location data dropped) plus a 400px small copy
    for the grid; each sends on its own with Try again. Tap for full size;
    Remove keeps it 30 days.
  - Documents tab: "Add a document" pop-up with a typed name and a PDF or
    image (images shrunk). Open and Remove.
  - Files open through `/cars/<car>/files/<file>`, which checks the
    Operator and then sends a 5-minute link, so page links never go stale.
  - Migration 0015: new file kinds, and on `files` a two-column link to the
    car, the document name, and a link from a small copy to its photo,
    with database checks. The admin role is not granted the new columns.
  - Shared pieces: FilePicker (packages/ui + catalogue), shrinking to any
    size, shared upload action helpers (the logo now uses them too).

- In-app camera and photo names (Abhi's request): "Take photos" opens a
  camera inside the app for many shots in a row (strip with take-out, Done
  sends all); "Add from gallery" still picks from the phone. Photos are sent
  one after another and named "1ABC234 2026-10-30 001" (rego, day on the
  Operator's clock, number per car per day, locked so two at once never
  share a number). Opened or shared files use their name. Migration 0016
  named photos already uploaded and added a one-name-per-car rule. No
  in-app PDF reader: the phone's own viewer is used (decided with Abhi).
  New shared piece: CameraCapture (packages/ui + catalogue).

- **Phase 2 step 2c, part 2 — attachments:** "Attach" on each rego
  renewal, insurance policy (car page and policy page), cost, the purchase
  and the sale. Several files at once, images shrunk on the phone, named
  after the record ("1ABC234 rego 2027-10-29 1"). Purchase and sale papers
  go in the private identity storage and every opening is logged. Files
  open through `/attachments/<file>`, which checks the Operator first.
  Migration 0017: two new file kinds and a two-column link from `files` to
  each record kind, with database checks. Policy page Log now includes its
  papers.
- Lists: a tap anywhere on a card (phone) or row (computer) opens it, not
  just the rego or name; the row tints under the mouse. One change in the
  shared list piece, so every list has it. Push notifications added to the
  roadmap (Phase 5, with the email reminders).
- Phone feedback (from Abhi's wife's test): a back arrow at the top of
  every page below a main section (stays put on a phone); the phone's back
  button now closes pop-ups, the camera and the new in-app photo viewer
  instead of leaving the page, and switching car tabs no longer piles up
  in the back history. Photos and image papers open full screen in the app
  (swipe, arrows, ✕, "Open to save or share"). Buttons have outlines and
  icons, risky ones in red; each card's main Add button is solid and full
  width on a phone. Car tabs are icon tiles on a phone, pills on a
  computer. Renewals, policies, costs, documents and readings show as their
  own small cards. New shared pieces: PageHeader, RecordList/RecordItem,
  ImageViewer, a "danger" button style, icons on buttons (packages/ui +
  catalogue). lucide-react added to packages/ui and the admin app (already
  used by the Operator app). Checked at 375px against a local copy of the
  app with test data.

- **Phase 2 step 3, part 1 — Renters** (plan:
  docs/plans/phase-2-step-3.md): Renters in the menu; a list (search,
  status filter, export logged); Add/Edit with name, preferred name, phone or
  email (one needed), date of birth (16 or older), home and postal address
  (Google search, "same as home"), emergency contact; a Renter page with
  "Still needed before renting", a note for other Renters sharing a phone or
  email, Status (Do not rent needs a private reason), Archive/Restore and a
  Log that never shows the details themselves. Migration 0018: `renters`,
  forced row-level security, no deletes, no admin access (tested). Shared
  pieces pulled out on the way: the Log card, the "Save status" ending and
  list exports.

- **Phase 2 step 3, part 2 — licences:** a Licence tab with the licence
  (issued in a state or overseas with its country, number tidied as typed,
  class, type, expiry) in a pop-up, refused if another Renter has it
  (archived ones included, with a link); front and back scans (camera or
  file) in the identity storage, no previews, every View logged; the
  licence expiry badge on the page and a Licence column on the list (search
  by licence number); Settings → Renters "Due soon" days; "Still needed
  before renting" now puts the licence first and treats an expired licence as
  missing. The Log names files by what they are ("Licence scan opened").
  Migration 0019: licence columns with checks and a one-licence rule, the
  scan file kind with a two-column link to its Renter and one scan per side.
  Shared pieces on the way: one "Due soon" settings form, record-upload steps,
  the pop-up form frame and file link moved to shared components.

- **Phase 2 step 3, part 3 — notes and access requests:** a Notes tab
  (several lines, facts-only hint, newest first with who and when, Remove
  note keeps it on record); "Download everything we hold" on the Details tab:
  one Excel file with Details, Licence, Notes, Licence scans and the full
  Log, each download logged. Migration 0020: `renter_notes` (forced row-level
  security, never edited or deleted, no admin access). The Log now includes
  notes. Shared on the way: several-sheet Excel files in core.

- **Phase 2 step 4, part 1 — Renter links, sending and the code** (plan:
  docs/plans/phase-2-step-4.md): a "Details form" card on the Renter page
  (Send details form, Copy link shown once, Send again, Cancel link,
  Expired/Locked); the link page at `/r/<secret>` asks a new phone for an
  emailed 6-digit code (10 minutes, 5 tries then locked, 3 codes an hour) and
  remembers the phone; until then it shows only the business name and a
  masked email. Emails from the Operator's name with reply-to the Operator.
  Settings → Renters: how many days links last (7). Migration 0021:
  `renter_links`, `renter_link_devices`, a reply-to on the test inbox, and the
  one narrow function that finds a live link from its fingerprint.

- **Phase 2 step 4, part 2 — the form the Renter fills in:** once the phone
  is confirmed, the link shows a privacy notice naming the Operator, then a
  phone-first form: their details as on file to correct, date of birth and
  home address needed, the licence typed fresh (never shown back), and photos
  of the front and back (camera or file, shrunk on the phone, identity
  storage; a new photo replaces the last; only "Added" is shown). Address
  search works on the form, 50 per link. What is typed is kept on the phone
  until sent. "Send to (Operator)" needs both photos; then "Thanks, (Operator)
  will check your details", also on every later visit. Nothing on the record
  changes; the Renter page's Details form card shows "Waiting for your
  review". Migration 0022: `renter_submissions` (one waiting per Renter),
  submitted licence photos on `files` linked to the link and the submission,
  and the link's address-search count. Shared on the way: the Renter details
  boxes, licence boxes and Take photo / Choose file buttons are now one piece
  each, used by the Operator's forms and the link. Fixed in passing: the
  licence number's "Required" now shows even before "Issued in" is chosen.

- **Privacy policy template for Operators (draft):**
  docs/legal/renter-privacy-policy-template.md, written from the OAIC's APP 1
  guidance and what the app actually holds, with placeholders and notes for
  the Operator. One lawyer review before launch (decided with Abhi: draft
  ourselves, review once).

- **Phase 2 step 4, part 3 — the Operator's review:** "Waiting for review"
  badge and filter on the Renters list; a Review button on the Details form
  card; the Review page shows every detail "on file → sent" with changes
  highlighted, and the two photos behind View (logged). **Approve** copies the
  details and licence in exactly as an edit would (refused if another Renter
  has the licence, with a link) and the photos become the licence scans (old
  ones to the bin). **Send back** with a note: emailed to the Renter (no link
  in the email: only fingerprints are kept, so they use the one they have);
  their link shows the note with what they sent filled in, and their photos
  stay added. Needs a working link (otherwise "send a new link first"). The
  daily clean-up removes never-approved submissions 30 days after their link
  ended, photos to the bin. Migration 0023: the grant that turns photos into
  scans, and two narrow database functions for the clean-up (the app still
  cannot delete anything itself). Shared on the way: one route helper for
  opening licence images, the in-transaction steps for saving details and a
  licence, and the licence-on-file message.

- **Phase 2 step 5 — retention** (plan: docs/plans/phase-2-step-5.md):
  licence scans go to the bin 12 months (Settings → Renters, 1 to 60) after
  the later of being added and the Renter's last rental, never while a
  rental, fine or dispute is open (hooks ready for Phases 3 and 4); the
  Licence tab shows "Kept until about (date)" and says when the timer deleted
  one. Everything a Renter sent through a link (approved too) is removed 30
  days after the link ended; scans made from it stay. "Download everything we
  hold" has a "Sent through link" sheet. All in the nightly clean-up, safe to
  re-run. Migration 0024: the narrow function that finds Operators with old
  scans, the wider submission clean-up, and one column grant. Shared on the
  way: the settings form now takes days or months; one "bin as System" step.
  Fixed on the way: approved photos could have looked like unsent link photos.

- **Full code review** (docs/reviews/2026-10-31-full-code-review.md), then
  group A fixed (security and personal data): link code lock counted over
  the link's life (10), pasted codes fixed, links stop on approval, archive,
  email change, lock or suspension; sign-in attempts claimed before the
  password is checked (no burst guessing); clean-up functions clamp their
  own cut-offs; admin reads only who/what/when of history; production
  refuses the test inbox and codes left email subjects; uploads go to a
  holding address and only checked bytes move on, confirmed only by their
  uploader, without races; address lookups on links fully capped; the phone
  draft keeps less; both apps refuse being framed. Migration 0025. Also fixed:
  the Review button that part 4c had missed.

- **Code review group B** (things that break or mislead): CI now builds both
  apps (as Vercel does, after a test-inbox check stopped deployments for a
  while) and checks formatting, and migrations run only after CI passes;
  friendly error and not-found pages; no upload stuck on Sending; retention
  fixes (year on Kept until, months recorded with timer deletions, reason in
  the Log, holds required, month ends, migration 0026 backfill); photos sent
  through links in the everything-held download and the Log; a warning before
  lowering how long scans are kept; a failed link email still shows the link;
  the database pool survives Neon closing idle connections; the nightly run
  works in parts and batches; downloads in local time and no apostrophes in
  Excel; re-saving a sale in the repeated daylight-saving hour keeps its
  time; settings store only what was changed; the sign-in hard limit applies
  to the login system's own endpoints; the first Admin is created under a lock.

- **Code review group C** (rules, accessibility, tidy-up): Settings number
  boxes take digits only; required notes and asterisks on the status forms,
  licence photos and document uploads; hints and refusals read out by screen
  readers; Retake waits while a photo sends; Tab in an address box keeps what
  was typed; filter dropdowns wait for Enter; small links get 44px; "Rego
  expires" column; DoTDirect only for WA; policies can be restored; repeated
  code merged (tabs, photo slots, nightly loop, messages). Migration 0027:
  submissions hold the same rules as Renters and must use their own Renter's
  link; identity files must be in identity storage; history can't be wiped
  in bulk or written as someone else; clean-up indexes; two new guard tests.
  Also: secret helpers kept out of browser code, health check answers 503
  when the database is down, accented makes ("Škoda") match, next year's
  models allowed from midnight on 1 January, download names always safe.
  Put off: a shared sign-in rate limit (launch checklist).

- **Library swap** (docs/plans/library-swap.md, approved): every hand-built
  piece an established library does, swapped. Browser tests first
  (Playwright on the admin app against a throwaway database, in CI), which
  found four real gaps, all now fixed. Then: dates on date-fns, phones on
  libphonenumber-js, the country list, device names (Bowser), file types
  (file-type), CSV (Papa Parse), typo suggestions (Fuse.js), the
  breached-password check from Better Auth, photo shrinking (Compressor.js),
  the photo viewer (yet-another-react-lightbox, with zoom), pop-ups and
  searchable boxes on Base UI, the code box on input-otp, forms on React
  Hook Form, lists on TanStack Table and nuqs (search without a page
  reload), money and formatted boxes on react-number-format. Kept native on
  purpose: dropdowns and tick boxes. Behaviour changes: Tab in the make box
  keeps what was typed; CSV puts quotes round escaped text. A local
  database now uses the standard Postgres driver (tests only).

- **Finishing the swap properly** (plan stage 9): a third-party licences
  file built with each app; the Google Places address is a setting
  (GOOGLE_PLACES_API_URL); the suggestion box in the catalogue; the make box
  opens on tap again (lost in stage 5); browser tests for the Operator app
  (invite and authenticator, a car with a photo and a document, a Renter
  and their link) on LocalStack and a Places stand-in, sharing one toolkit
  (@fleetapp/e2e); axe-core checks on every page, which found too-faint
  greys and reds, now darker; four more forms on the shared helper; a
  JavaScript download budget per page; Renovate settings; CLAUDE.md rules
  32 (libraries first) and 33 (every screen proven in a browser). Fixed on
  the way: test databases left a Docker volume each (25 GB); the admin build
  failed for a while (no public folder) and new settings were missing from
  the apps' turbo.json (APP_STAGE too); both fixed, CI green.

- Abhi added GOOGLE_PLACES_API_URL (config) to the web Vercel project and
  installed Renovate (Renovate only, scan and alert). Renovate's Dependency
  Dashboard is GitHub issue #3; update pull requests start on Mondays.

- The licences file is now built by reading the installed packages, not
  pnpm's listing, which failed on Vercel's cached installs (it needs pnpm's
  download store). It lists only what ships: 199 libraries for the Operator
  app, 173 for admin.

- Phase 3 slice 1 — bookings (plan: docs/plans/phase-3.md):
  - Migration 0028: `rentals`, `rental_rates` (append-only) and `car_holds`.
    The database refuses two holds on one car that overlap (exclusion rule;
    back-to-back allowed; ongoing = no end), refuses a status move that
    skips a step, and refuses any change to a rental's copied settings.
    Row-level security on all three; the admin app gets nothing (tested,
    and the "no Renter data" guard now covers rental tables).
  - Booking code: create as a draft or a booking, book a draft later
    (checked again under its own settings), cancel with a reason (car
    freed). Booking problems refuse (Do not rent, car sold or written off);
    handover problems are allowed, logged, and listed on the rental page.
  - Screens: Rentals in the menu, Rentals list, New rental form, rental
    page, Rentals tab on cars and Renters, calendar (month grid on a
    computer, list on a phone), Settings → Rentals.
  - New shared pieces: date-time picker (React Aria), record picker (Base
    UI), bookings calendar (FullCalendar, free views). New libraries
    pinned: react-aria-components 1.22.1, @internationalized/date 3.12.4,
    @fullcalendar/react 7.1.3, temporal-polyfill 1.0.6.
  - Browser tests for the whole booking flow, phone width, keyboard, and
    axe on every new page. Checklist rows O-225 to O-237 and A-60.

- Licence scans and rentals: the nightly clean-up, the "lowering deletes
  N scans" warning in Settings and the Licence tab's "Kept until" now all
  use rentals. A Renter with any rental not yet closed (draft, booked, out,
  or returned with the bond still held) keeps their scans; afterwards the
  timer counts from their last return. Tested with real rentals.

- Phase 3 slice 2 — contract templates and issued documents:
  - Migrations 0029 and 0030: contract_templates (one default per kind),
    contract_template_versions and issued_documents, both append-only; an
    issued document's PDF can never be binned or swapped once confirmed.
  - Templates: written in a TipTap editor (headings, lists, bold, italic,
    underline, dividing line) with Insert field for 27 merge fields; links,
    pictures and code can't be added. Saving a change makes a new version.
    Starter template: layout and headings only, no legal wording.
  - PDFs made on the server with react-pdf: the business's logo (PNG or
    JPEG; WebP logos are left off), page numbers, a red "Preview" notice.
    Template preview (fields shown by name) and a filled-in preview on each
    rental, listing details not on file. Issuing (store once, SHA-256,
    numbered versions) is built and tested, used from slice 3 (signing).
  - Screens: Settings → Contracts (list, add, editor, versions, Log),
    Contract card on rentals. Browser tests, axe, budgets.
  - New libraries pinned: @tiptap/react, @tiptap/pm, @tiptap/starter-kit,
    @tiptap/core 3.32.0; @react-pdf/renderer 4.9.0.
  - (Since batch 4: PDFs embed Noto Sans, so every European name prints.)
  - Fine admin fee merge field comes with fines (Phase 6).

- Phase 3 slice 3 — signing the contract on the Renter's phone:
  - Migration 0031: a "sign contract" link purpose; a signing link names
    its rental, the template version and the fingerprint of the filled-in
    text it was sent for; one live signing link per rental; signing
    evidence (append-only, web only, never in the log).
  - Operator: the rental's Contract card sends the contract for signing
    once nothing is missing, shows the link waiting (Send again, Cancel
    link) and, once signed, "Contract signed" with the signed PDF.
    Cancelling a rental cancels its signing link.
  - Renter: code → their details → the whole contract → two ticks → draw
    (signature_pad) or type their name → signed. The code, opening the
    contract and signing are recorded with time, internet address and
    browser. If the rental or template changed since sending, signing is
    refused. The signed PDF has the signature and a signing record page,
    is issued for good (SHA-256) and emailed to the Renter and the
    business. The link is then used up.
  - New shared pieces: signature pad, contract reader (rendered on the
    server, nothing extra downloaded). Libraries pinned: signature_pad
    5.1.4, @tiptap/static-renderer 3.32.0.
  - LocalStack honours the "never overwrite" save: the full browser test
    issues a real PDF through it.
  - Browser tests for the whole flow at phone width with axe; the signing
    page budget is 445 KB. Checklist rows O-247 (updated), O-248 to O-259,
    A-62 and A-63.

- Phase 3 slice 4 — bonds (recorded by hand; Stripe collection is Phase 4):
  - Migration 0032: bond_movements (received, refunded, deducted,
    correction) with a generic payment method type (cash, bank transfer
    now; card and direct debit later). Never changed or deleted; a
    correction cancels one entry exactly, once; the database refuses
    anything that would leave less than nothing held. Web app only.
  - Rental page: Bond card (required, held, still to receive, entries),
    Record bond received (amount, how, day, reference in capitals),
    Correct on each entry. More than the rest of the bond is refused.
  - Before handover lists a short bond when the rental was made with
    "Bond required before handover" on. The block and override come with
    the handover (slice 5).
  - Bond entries in the rental's Log (amount, kind and how only).
  - Checklist rows O-260 to O-265.

- Phase 3 slice 5 — handover on the Operator's phone:
  - Migration 0033: inspections (handover and return checklists),
    damage marks, possessions (the database refuses two possessions of one
    car that overlap), checklist photos linked to their checklist, the car
    status Rented. A finished checklist, its marks and photos can never be
    changed. Web app only.
  - Rental page: Handover card (start, continue, cancel; once done, the
    report). Checklist page at phone width: photos on the list, kilometres
    (never below the car's last reading), fuel, keys, accessories, notes,
    damage on a car outline (tap, or choose the area), and the Renter's
    signature on the phone; a reason is needed if the bond is short.
    Acceptance needs the contract signed and no licence or car problems.
  - On acceptance: the report PDF (with small copies of the photos and the
    signature) is fixed and emailed; the rental is Active, possession
    starts, the car is Rented, its kilometres recorded.
  - Poor signal: the page opens with no signal once visited; photos and
    marks wait on the phone and send themselves. New libraries: dexie
    4.4.7, serwist and @serwist/turbopack 9.5.13, esbuild 0.28.2.
  - Settings → Rentals: the handover photo list (8 by default).
  - Found and fixed on the way: the Renter's Licence tab failed to open
    (since the scan retention fix on 1 Nov); now covered by the handover
    browser test.
  - Browser tests for the whole handover at phone width, with no signal
    part way; handover page budget 730 KB. Checklist rows O-266 to O-276
    and A-64.
- Demo data for testing (2 Nov 2026): Settings → Demo data, shown only on
  the test site (never when APP_STAGE is production, and only while email
  goes to the test inbox). One button fills the signed-in business, step by
  step, with 50 cars (DEMO01 to DEMO50: mixed makes, years 2016 to 2025,
  states, statuses, rego current, due soon, expired, direct debit and none,
  four insurance policies, purchases, costs, a photo each), 40 Renters
  (licences from several states and overseas, provisional, expiring and
  expired, made-up scans, notes, do-not-rent, archived, details forms sent)
  and 34 rentals (14 out now with their handovers done in the past, 2 of
  them overdue; 10 booked; 6 drafts; 4 cancelled; bonds full, part and
  corrected; contracts marked as demo, and some sent for signing). Made
  through the app's own code, so every rule and log applies. Pressing again
  adds only what is missing. Database and browser tests cover a whole run. Checklist rows O-277 to O-279.

- Dashboard, fleet at a glance and a calmer calendar (2 Nov 2026, plan:
  docs/plans/this-week.md), asked for by Abhi for fleets of ~100 cars on
  long rentals. No schema change.
  - Home: New rental / Add a car / Add a Renter; Needs attention (overdue
    returns, late pickups, this week's bookings not ready and why, Renter
    details to review, rego or insurance due, licences due of Renters
    renting, late back from the workshop); Today and this week; Fleet
    (counts by status that open the cars list, idle cars longest first).
  - Cars list: status counts above it; a Now column (who has the car and
    since when, or how many days it has sat idle).
  - Calendar with all cars: only pickups and returns; one car: its rentals
    in full.
  - New shared piece: count links (in the component catalogue).
  - Tests: date rules in the Operator's timezone (core), every dashboard
    list against the demo business plus another Operator seeing none of it
    (database), and the dashboard, cars counts and calendar in the browser.
    Checklist rows O-280 to O-285, A-65; O-236 updated.
  - Later: a one-row-per-car fleet timeline (DayPilot Lite, Apache-2.0, a
    candidate) once Abhi has used the dashboard.

- Phase 3 slice 6a — the return (plan: docs/plans/phase-3-slice-6.md):
  - Migration 0034: a return can record that the Renter was not there.
    New setting: "Must the Renter sign when the car comes back?" (off).
  - Rental page: Return card (start, continue, cancel; once done, when and
    Open return report). The handover and return cards share one piece.
  - Return checklist on the phone (same page pieces as the handover, so
    it also works with no signal): the handover's photo beside each slot,
    its fuel beside the fuel box, its damage greyed and lettered on the
    outline; new damage numbered in red, each with a photo.
  - Last step: the return time (now, or the real time of an after-hours
    drop-off; never before the handover or in the future), where the car
    goes next (Available, In service or Off road with reason and date),
    and the Renter's signature or "not here". Loaded only once the
    checklist is complete, so the page stays light.
  - Finish return, in one go: report fixed and emailed (photos side by
    side, kilometres driven, fuel then and now, new damage), possession
    ended at the return time, rental Returned, the car's booking hold
    released (an early return frees it), car status and kilometres set.
  - Bond card: "Held until" (return day plus the rental's bond hold days).
  - Demo data: three returned rentals (R35 early, R36 late with new
    damage, R37 after hours with the Renter not there, car to service).
  - Tests: return rules (core), checklist return rules (database), the
    whole return on the server, and on a phone in the browser. Return page
    budget 800 KB. Checklist rows O-286 to O-293 and A-66.
  - Found and fixed on the way (handover too): a photo taken of a damage
    mark while the mark itself was still sending waited up to 15 seconds,
    and meanwhile the mark read "Not taken". It now goes straight after,
    and reads "Waiting to send". Checklist photos keep their size while
    loading, so the page no longer jumps.

- Phase 3 slice 6b — damage records and insurance claims (plan:
  docs/plans/phase-3-slice-6b.md):
  - Migration 0035: damage_records and insurance_claims (RLS forced, each
    link checked within the business, one record per return damage mark,
    one claim per record, amounts in whole cents, never negative; archived,
    never deleted). Photos can belong to a damage record.
  - Each new damage mark at a return becomes an open damage record inside
    the return itself, under that rental and Renter.
  - Car Damage tab (open first) with Record damage for anything found
    another way. Damage page: where on the car, photos, who had the car
    (suggested from possession that day, confirmed by the Operator),
    status (Open, Repaired, Not repairing with a reason), the insurance
    claim (policy and excess from the car's policy that day, claim
    number, status, dates, amount paid out), Remove for hand-recorded
    ones, and the Log.
  - Rental page Damage card; dashboard "Damage open" and "Claims under way".
  - Demo data: new damage on R35 and R36's returns, two found later
    (DEMO03 while out, DEMO38 between rentals), claims lodged, declined
    and paid. On a business whose demo returns ran before today only the
    two found later appear.
  - Tests: claim form rules, damage from a return, the possession
    suggestion, claim defaults, another Operator refused (server and
    database), and the whole flow on a phone in the browser. Damage page
    budget 435 KB. Checklist rows O-294 to O-303; O-278 updated.

- Phase 3 slice 7a — changes of terms (plan: docs/plans/phase-3-slice-7.md):
  - Migration 0036: rental_changes (each change with before and after,
    reason and status; only the status moves on and the signed form is
    added once; never deleted; one rate change waiting at a time). Signing
    links can be for a change (sign_change).
  - Rental page Changes card: change or set the end date (the car's hold
    moves with it; refused if it runs into the next booking), make it
    ongoing, and change the weekly rate. An ongoing rental given an end
    with less notice than its terms is allowed and marked Short notice.
  - A rate change is emailed to the Renter as a change of terms to sign,
    and becomes the rate only once signed. Send again, withdraw, open the
    signed form. The Renter's signing page signs a change as it does the
    contract (one shared signing path).
  - Settings → Contracts: a Change of terms template starts from its own
    layout; new "Change of terms" fields.
  - Found and fixed on the way: the contract card's link status and
    Cancel link looked at any signing link of the rental, so they would
    have picked up a change's link.
  - Demo data: R03 extended two weeks; R05 with a rate rise waiting.
  - Tests: change rules (core), the table's rules and isolation
    (database), end and rate changes with holds and signing (server), and
    the whole flow on a phone in the browser. Rental page budget 480 KB.
    Checklist rows O-304 to O-310; O-278 updated.

- Phase 3 slice 7b — car swaps (plan: docs/plans/phase-3-slice-7.md):
  - Migration 0037: car_swaps (old and new car, reason, the two
    checklists, the signed form; one under way per rental; kept for good
    once finished). The rental's car can only change through its swap.
  - Rental page Car swap card: Swap car (only Available cars that are free
    for the rest of the rental), then Continue swap or Cancel swap while it
    is under way, and finished swaps with Open swap form. The rental's own
    return waits while a swap is under way.
  - Swap step 1: the car handed back, checked as a return beside its
    handover. Step 2: the new car's photos, kilometres, fuel, keys and
    damage, then where the old car goes and the Renter signs on the phone.
    Both checklists keep working with poor signal.
  - Finishing issues three documents (swap form, return report for the old
    car, handover report for the new one), emailed to the Renter and you,
    and moves possession, the car holds, both cars' statuses and the
    rental in one go.
  - Settings → Contracts: the Car swap form template has new "Car swap"
    fields (old car, new car, when, why).
  - Demo data: R04 swapped from DEMO04 (to the workshop) into DEMO37.
  - Tests: the table's rules and isolation (database), start, cancel and
    finish (server), and the whole swap on a phone in the browser. Swap
    page budget 730 KB. Checklist rows O-311 to O-316; O-278 updated.

- Fleet timeline (plan: docs/plans/this-week.md, section 4):
  - Rentals → Timeline: one row per car (sold and written-off cars left
    out), four weeks across from this week, each booked or out rental a
    bar that opens it. Earlier, This week and Later move a week at a time,
    never before this week (rentals already back are no longer held, so
    past weeks would look empty). On a phone it swipes sideways.
  - Built on DayPilot Lite's Scheduler (Apache-2.0), pinned at 6.1.0
    (6.2.0 is under 14 days old). Read only: no dragging. Its bars are not
    reachable with Tab on their own, so each bar is a plain link, read out
    with its dates; the accessibility check passes with no exceptions.
  - Booking colours now live in one shared file for the calendar and the
    timeline. Added to the component catalogue.
  - Tests: the week rules on the Operator's clock (core), the page on a
    phone with the keyboard, accessibility and a 310 KB budget (browser).
    Checklist rows O-317 and O-318.

- Fleet timeline v2 (plan: docs/plans/timeline-v2.md), from Abhi's
  feedback on v1:
  - Loads a quarter back and half a year ahead and opens at today:
    scroll or swipe through it smoothly. The past comes from who really
    had each car (finished possessions, rule 15), so returned rentals and
    swapped-out cars show; today on comes from the bookings. Today button,
    and Go to a date for anything further out.
  - Zoom: Days, Weeks, Months. Fills a big screen (the page uses the full
    width), never narrower than stays readable on a phone.
  - Choose cars: search, status (All, Available, Out, Workshop) and "Only
    these cars"; kept in the page address. On a phone the less used
    choices fold under More choices so the timeline shows first.
  - A car's name opens a quick-view panel (from the bottom on a phone, the
    right on a computer): status, kilometres, rego and insurance expiry,
    who has it, next booking; Open car page, New rental for this car.
  - Tap an empty day: New rental opens with that car and day filled in
    (the form now takes a start day).
  - Workshop and off-road time striped to the expected back date; today
    shaded; a legend.
  - New shared pieces (on Base UI, no new library): slide-in panel, choice
    buttons, several-records picker; all in the component catalogue.
    Found on the way: Escape in a several-records picker emptied every
    choice (Base UI's default); it now only closes the list. The
    one-record picker and the new one share their parts.
  - Not included on purpose: dragging bookings (changes stay on the rental
    page, where every check runs).
  - Tests: window, zoom and filter rules (core); the past possessions,
    another Operator seeing none (server); phone, touch screen and
    computer in the browser with keyboard and accessibility checks. Page
    budget 410 KB. Checklist rows O-317, O-318 updated; O-319 to O-323.

- Phase 4 slice 1 — the ledger and weekly charges (plan: docs/plans/phase-4.md):
  - Migration 0038: charge types (built-in and the business's own, each
    with its GST treatment; archived, never removed) and ledger lines
    (charge, payment, credit, refund, reversal; only ever added, a
    reversal undoes exactly one line once; one rent charge and one credit
    per period). The admin app has no access.
  - Rent is charged in advance from the handover (not the planned start):
    a part week up to the charge day, then weekly, each day at the rate in
    force on it, and an unused-days credit after an early return. The
    daily run (16:00 UTC, after midnight everywhere in Australia) works
    one business at a time and never charges twice; a handover or return
    charges its rental at once.
  - GST is worked out per line from its type and whether the business was
    registered on the day, and stored on the line for good.
  - Screens: the rental's Money card (balance, newest lines, Add charge,
    Record payment, Reverse), the Renter's Money tab (every line, with the
    car), Settings → Charges (GST per type, add and archive own types),
    and Charge the Renter on a damage record (excess filled in).
  - Demo data: rent on every handed-over rental, payments by bank transfer
    for all but the two overdue rentals, one half paid, a cleaning charge.
  - Found on the way: the bond and payment forms now share one component.
  - Tests: every rounding case, rent periods and credits (core); the
    ledger's rules and isolation (database); rent from the handover, a
    mid-week rate change, the credit, GST per type, reversals, the daily
    run twice, another Operator refused (server); the money screens on a
    phone in the browser. Settings → Charges budget 445 KB. Checklist rows
    O-324 to O-331; O-278 updated.

- Phase 4 slice 2 — invoices, receipts and statements (plan: docs/plans/phase-4.md):
  - Migration 0039: numbering per business (invoices and credit notes
    share a run, receipts their own), billing documents and their ledger
    lines. No gaps or repeats, enforced by the database; append-only;
    the admin app has no access.
  - A tax invoice for each week's rent (an invoice when not GST-
    registered), one-off charges on the next weekly invoice by default
    (or at once, setting), an adjustment note (credit note) for each
    correction, a receipt for each payment, and statements for any days.
    Each is a fixed PDF with its fingerprint, emailed to the Renter.
  - Issued as things happen and caught up nightly after the rent run.
  - Screens: the rental's "Invoices and receipts" card (open, email
    again, invoice now, statement), the invoice number on each money
    line, and Settings → Invoices (numbering, emailing, one-off charges,
    how to pay). CLAUDE.md rule 7 clarified for "How to pay".
  - Demo data: the payments' receipts and any invoices waiting.
  - Tests: numbering, line kinds, totals and statements (core); gapless
    numbers including six issued at once, a failed issue using no
    number, append-only and isolation (database); invoice, holding a
    one-off charge, receipt, adjustment note, catch-up, statement,
    numbering settings, another Operator refused (server); the screens on
    a phone in the browser. Settings → Invoices budget below.

- Phase 4 slice 3 — the Operator connects Stripe (plan: docs/plans/phase-4.md):
  - Stripe's official library (stripe 23.0.0) behind a payments interface
    with a stand-in for every test; three new settings (PAYMENTS_TRANSPORT,
    STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET), off until the AGS Stripe
    account is set up.
  - Migration 0040: each business's Stripe account and Stripe's events,
    recorded once; an event's business found only from its account.
  - Settings → Payments: Connect Stripe opens Stripe's own onboarding; the
    state is always read from Stripe; Open your Stripe dashboard. The
    setup checklist's Stripe step now links there.
  - Tests: account states (core); one account each, the lookup, events
    once, isolation (database); connecting, refreshing, events signed,
    repeated, about nobody, another business's (server); the real Stripe
    signature check offline; the page and the events endpoint in the
    browser. Checklist rows O-343 to O-347.
  - Set up by Abhi on 3 Nov 2026: the AGS Stripe sandbox "Fleet dev",
    Connect (sellers collect directly, Stripe-hosted onboarding, full
    dashboard, Stripe liable for losses), the event destination "Fleet dev
    events" (4 v2 account events, thin) at the dev site, and the three
    settings in Vercel. A test business connected end to end and showed
    Ready; every event delivered with 200.
  - Fixed on the way: Stripe marks capabilities restricted while it checks
    new details; that now reads "Stripe is checking your details".

- Phase 4 slice 4 — the Renter's direct debit and bond (plan: docs/plans/phase-4.md):
  - Stripe's hosted page on the business's account: set up a BECS direct
    debit, and pay the bond by card or bank debit. Only Stripe's IDs kept.
  - A payments link: carried on to straight after signing, emailed, or
    shown as a QR code to scan on the spot. Change of bank: send it again.
  - Rental page: "Direct debit and bond by Stripe" card (state, payments,
    Email the link, Set up on the spot). Handover asks for the direct
    debit (Settings → Rentals, default yes; override with a reason).
  - Migration 0041; a second Stripe event destination's secret
    (STRIPE_CONNECT_WEBHOOK_SECRET). The Stripe settings are now listed in
    turbo.json (missed in slice 3).
  - Tests: direct debit rules (core); one active direct debit, payments
    forward only, the bond entry matching once, isolation (database); the
    link, set up once, replaced, cancelled by the bank, card bond, bank
    debit cleared or bounced, another business's account ignored, carried
    on from signing (server); the whole journey on two phones in the
    browser.
  - Also: the setup checklist's contract and cars-and-Renters steps tick
    from real records; Renovate keeps ranges for engines and peer
    dependencies (its Node 26 pin had broken the pin-dependencies PR).

- **Full code review, 4 Nov 2026** (docs/reviews/2026-11-04-full-code-review.md):
  the whole app before slice 5, every finding checked by two independent
  checkers. 155 items (13 serious, 82 medium, 60 small); the known slice-4
  list confirmed or refuted item by item. Sound: business separation,
  gapless numbering under load, Stripe event handling, Renter link secrets,
  GST rounding. Fix order agreed: rent maths, then bond and direct debit
  (both before slice 5), then logins, signing, privacy, database updates.
  CLAUDE.md now asks for a review of each slice before it is called done.

- **Review fixes batch 1: rent in 24-hour blocks** (plan:
  docs/plans/review-fixes-batch-1.md, approved 4 Nov 2026 with Abhi's
  direction: daily rate plus a cheaper long-term rate, blocks from the
  handover time, re-priced at the daily rate below the long-term minimum
  with a waiver):
  - Migration 0042: car prices; rentals keep their block terms (long-term or
    short hire, grace minutes, long-term minimum, booked blocks, waiver
    reason); rates from a block; exact block periods and correction lines on
    the ledger, one original charge per period and a trigger refusing
    overlaps; a Daily rent charge type; rate changes from a rent week.
  - Rent: long-term weeks charged in advance, short hires their booked days
    at the handover then each extra day; at the return unused days credited
    and early long-term returns re-priced (Waive the daily rate on the Money
    card). Each rental is worked on its own, locked, and corrected to what it
    should cost, so returns on rent day, back-dated returns, rate changes,
    waived weeks and timezone changes no longer charge wrongly.
  - Rate changes start at a rent week, once per week, and can't be signed
    after it starts. Cancelled bookings keep their Money and Invoices cards.
    Credit notes follow the invoice they correct, print minus amounts and
    name what is taken back; taking back a credit gets an invoice.
  - Nightly run: each part guarded, stops before Vercel's limit, timeouts on
    storage and images, and an alert email to AGS (new setting
    OPS_ALERT_EMAIL).
  - Screens: car Prices section and card, booking form prices and the
    long-term/short-hire line, Settings → Rentals (long-term minimum, grace
    period; the charge-day and part-week settings removed), rate change week
    list. Contract fields and default wording for the block terms.
  - Rentals booked before this (dev test data) are no longer charged.
  - Tests: block rules (core); the new columns, overlap trigger and
    isolation (database); the run, returns on time and early, re-pricing and
    waiver, rate weeks, late signing refused (server); browser tests updated.
    Checklist rows O-357 to O-362 new; O-227, O-237, O-307, O-324, O-325,
    O-332 and O-342 updated.
  - Moved to the money tidy-up: retrying failed invoice emails ("Not
    emailed", Email again).
  - Deep review of this slice (two checkers each): 7 problems fixed.
    Booked days count the grace period; changing the end before the
    handover works the terms out again, and a short hire can't become
    ongoing after it; shortening a booking no longer fails (review A6-2);
    the waiver is refused outside the 60-day lookback or after a manual
    reversal; picking a car always replaces both prices; rent after the
    return shows its real end; corrections are dated the day made; old
    contract templates still print, and one missing the rent terms shows a
    warning. Browser tests added for the waiver and the warning. Checklist
    O-363 new; O-359 and O-361 updated.

- **Review fixes batch 2: bond and direct debit** (plan:
  docs/plans/review-fixes-batch-2.md, approved 4 Nov 2026). Migration 0043.
  - Bond paid once on Stripe's page (one open page per rental, an hour
    each, recorded as soon as the Renter comes back); bond still clearing
    by bank debit shown and never taken again in cash; no Correct on Stripe
    entries; cancelled bookings holding bond listed as Bond to refund.
  - Direct debits: the newest the Renter accepted wins, the old one is
    cancelled at Stripe once the new one works; Stripe's news is never
    lost or failed for days.
  - Refunds and disputes made in Stripe reach the bond; Stripe gets a
    Renter's new name or email; disconnected Stripe accounts show as such.
  - Small items: the old QR code goes on Send again, override reasons kept
    only when needed, payments email after the save and naming the car,
    live site refuses Stripe test keys, per-link hourly limits.
  - Not done: older test rentals still ask for a direct debit (their
    settings can't change, rule 14); fixing how snapshots are made is its
    own small plan. Stripe sandbox checks moved to before slice 5.
  - Deep review: 10 findings, each checked twice; one disproved, the rest
    fixed with tests. Checklist O-364 to O-369 new; O-343, O-348 to O-352
    and O-355 updated.

- **Review fixes batch 3: logins and server safety** (plan:
  docs/plans/review-fixes-batch-3.md, approved 5 Nov 2026). Migration 0044.
  - Login actions the apps don't use are refused; a reset emails the
    owner; sign-ins recorded once, after the code, with wrong codes and
    locks; broken requests don't count towards the lock.
  - No code used twice; "remember this device" runs out 14 days after the
    code was last typed; 3 reset emails per login an hour.
  - Clear sign-in messages (paused business, switched-off Admin, no
    connection, too many tries); a switched-off Admin can't sign in.
  - Admin database login narrowed; database logins checked at start-up
    (docs/runbooks/database-roles.md); no personal data in error logs.
  - Doctored signatures, logos and templates can't stall the server; the
    test inbox runs only with APP_STAGE=development.
  - Paused business: payments links keep working (Abhi's decision).
  - Deep review of the login changes (each finding checked twice) found
    six problems, all fixed with tests: a remembered-device sign-in wasn't
    recorded; signing in could cancel a reset link just emailed; the code
    lock message never showed and an expired code step looped; two devices
    could use one code at the same moment; reset emails could beat the
    limit when sent at once; a cut-off picture crashed the page.
  - The handover return browser test that failed earlier passed in the
    full run after these fixes: it fails only sometimes. To look at on its own.

- **Review fixes batch 4: signing and documents** (plan:
  docs/plans/review-fixes-batch-4.md, approved 5 Nov 2026). Migration 0045.
  - Signatures keep every stroke; the Renter can type their name on the
    business's phone too. Accented names (Ł, ő, ș) print in every PDF
    (Noto Sans embedded; Abhi allowed its font licence).
  - A photo is never silently left out of a signed report: photos are
    stored as JPEG, and a photo that can't be added stops the signing.
  - What the Renter signs at handover, return and swap is exactly what was
    shown: the saved details and sentence on screen, signing blocked while
    a detail is unsaved, and a fingerprint checked under the lock. The swap
    shows its form in full and the returned car's damage.
  - Every emailed copy is recorded; the rental page says what happened and
    offers Email again. Report buttons open their own document (swaps'
    reports can be opened again). Possession has its own history lines.
  - Contract and change links: one per change, Cancel link for every link,
    "Changed since it was sent", replaced changes can't be signed, a
    stopped link says nothing was signed, a signed link says it's signed.
  - Known: the handover return browser test still fails in short runs (a
    damage photo taken right after its mark is added is lost); it passed
    in the last full run. Fixed in batch 5 (below).

- **Review fixes batch 5: privacy and records** (plan:
  docs/plans/review-fixes-batch-5.md, approved 5 Nov 2026 with 7-year
  retention). Migrations 0046 and 0047.
  - The nightly file clean-up no longer sticks on a retaken checklist photo
    or one bad file, and stops inside its time limit. Licence scans are kept
    only while a booking or car is out, not for ever after a return.
  - Photos never keep where they were taken; browsers keep no copy of
    licence pictures or contracts; the handover phone forgets a checklist
    when it is cancelled or finished (here or elsewhere), after 7 days, and
    at sign-out (warning first about unsent photos).
  - A damage photo chosen while its new mark is saving is kept (it used to
    be lost).
  - Signing records saved with the code they use; no internet address in
    the logs; "How to pay" kept out of the history; cars download and
    built-in charge types logged; the change form shows only what it is
    about.
  - One privacy notice for Renters on every link, a short line on the
    business's phone, emailed to Renters added at the counter (or a
    printable page when they have no email); a privacy policy link in
    Business details; no "reply" wording when replies can't arrive.
  - "Download everything we hold" is a zip of the full workbook and the
    documents and scans themselves.
  - Seven years after a Renter's last rental, with nothing open, a nightly
    job removes their personal details and bins their PDFs and photos;
    money lines stay. Lawyer to confirm before launch.

- **Review fixes batch 6: database update safety** (plan:
  docs/plans/review-fixes-batch-6.md, approved 5 Nov 2026). No table changes.
  - Database updates can no longer be skipped silently: our own update
    command stops, changing nothing, if one that ran was edited or one is
    out of order, and never lets two runs overlap.
  - CI proves each change's updates on a database already filled with the
    demo data, not only on an empty one.
  - GitHub will put the apps live only after their database update has
    worked (waiting for Abhi's Vercel token).
  - A runbook for the live database: setting up, updating, backups and test
    restores.

- **Review fixes batch 7, slices A to C** (plan:
  docs/plans/review-fixes-batch-7.md). Migrations 0048 to 0050.
  - Handovers: Do not rent, a sold car, a car still out, an early clash and
    missing insurance or rego are all checked before the Renter signs;
    cancelling a booking cancels its checklist; archiving a booked car or
    Renter is refused; a sale and a handover can't overlap.
  - Swaps: the form shows the new car; invoices name the car per charge;
    old-car damage links to who had it.
  - Phone: a damage mark is saved once; a bad photo is dropped with a note;
    Save details never sticks; cancelling a checklist asks first.
  - Cars and files: Sold only via a sale; no future purchase dates; archived
    cars read-only; removals ask first; Bring back for 30 days; removed tax
    papers kept 5 years; damage photos behind a charge or claim stay; old
    checklist photos move to cheaper storage after a year.

- **Review fixes batch 7, slices D and E.** Migration 0051 (admin car-model
  fixes).
  - Renter links: exact expiry times in emails; the code email says what the
    link is for; a failed code email uses nothing up; no links for an
    archived Renter; a failed sent-back email is said.
  - Money and settings: two first settings saves both kept; the next invoice
    number digits only, its set-up logged; archived charge types can come
    back; notice counted in calendar days; phone search without spaces.
  - Screens: tab names; darker outlines; auto-fill on the Renter's form; room
    for the tab bar; pop-up messages kept; required notes; screen-reader
    fixes; more pages checked by the browser tests.
  - Admin: archived cars never corrected; "Fix all N cars typed this way"
    (only cars not in the list, the spelling read from the car, no-op fixes
    skipped).
  - Review fixes: honest "couldn't send" wording; a sent code still counts
    as sent if its Log line fails; "Document added." message; code-step
    error linked to its box; outline buttons keep their light border;
    test runners clean up from the app folder even if a stop fails.

- **Look slice 2 (6 Nov, Abhi's go-ahead; branch
  `claude/compassionate-albattani-mdnp3i`, preview first).** Built to the
  approved mockups (docs/plans/look-and-feel.md, "As built" notes):
  - App frame: side menu stays put (Home, Rentals, Calendar, Cars, Renters,
    Settings); phone tab bar with More; business name in the top bar; the
    round initial opens Business details, Settings and Sign out.
  - Search in the top bar as you type (Cars / Renters / Rentals), the
    session's business only; on phones behind a search button.
  - Dashboard: Needs attention top 5 by urgency with "See all N" and a full
    /attention page; Today with links; Your cars tiles; no Owed card.
  - One rental's page: navy strip, Next step card, tabs Overview, Money,
    Papers, Log.
  - Rentals list: Renter, Car, When, Rent, Owing (from the ledger), Status;
    filters Out, Booked, Draft, To close, Finished; cards on phones.
  - Calendar page: Month, By car (the old Timeline, which redirects) and
    Day by day on phones; open a day; car filter.
  - Shared pieces: Menu, navy strip, row links, section label, view switch,
    week strip, quick search (all in the admin component catalogue).
  - Left out on purpose: "Next rent" on the strip and Charged/Paid totals on
    Money (new money arithmetic: proposed in docs/plans/look-slice-2-overdue.md);
    the Log "By" filter; grey reminders and rent runs on the month grid (no
    data yet). Claims under way now show only on each car's Damage tab.
  - Budget raised on purpose: /rentals/calendar 270 to 345 KB (car filter).
  - Test sheet: rows O-445 to O-469 and A-77 added; O-27, O-28, O-226,
    O-233, O-234, O-280 to O-283, O-303, O-317 to O-323 and O-348 updated.

- **Preview sign-in (7 Nov, Abhi's go-ahead).** Signing in on a branch
  preview was refused: the login only trusted APP_URL/ADMIN_URL, and the
  check runs whenever the browser holds a cookie (Vercel's preview sign-in
  leaves one). Now a preview with APP_STAGE=development also trusts its own
  *.vercel.app addresses (Vercel's VERCEL_ENV, VERCEL_URL,
  VERCEL_BRANCH_URL; `previewTrustedOrigins` in packages/auth), both apps.
  Production trusts only itself. The address check is also on in tests now
  (the library skipped it under NODE_ENV=test), with tests for refused and
  trusted addresses in both apps.

- **Cars and Renters pages in the new look (7 Nov, Abhi approved the
  mockups).** Cars list (filters All, Out, Available, In the workshop,
  Archived; a Now column; one tap per card on phones), one car's page (navy
  strip, Overview and the other eight tabs; Damage grouped Open, Claims
  under way, Repaired or left), Renters list (filters All, Renting now,
  Booked, To review, Do not rent, Archived; phone only, Owing, licence
  expiry only) and one Renter's page (navy strip with Owing and days late,
  Overview with Call/Text/Email). "Rented" is now "Out" everywhere;
  "Waiting for review" is now "To review". No schema change, no new money
  arithmetic.
  - Privacy: the licence number is off every screen (only in the Edit
    licence pop-up, the review page and Download everything we hold);
    licence photos are "on file" with Open (same short-lived link, logged);
    the Renters export no longer carries email.
  - Left out (no data or no money rule yet): "How they pay", Bond and
    Invoices across all a Renter's rentals and "bond held" on the strip; a
    "Details missing" list label; the Log "By" filter; a few small mockup
    lines. Old addresses (?status=rented, waiting_review, ?tab=details)
    still open the right place.
  - Budgets added on purpose: a car's page 500 KB, a Renter's page 445 KB
    (measured plus about 10%; they had none before).
  - Test sheet: rows O-477 to O-488 and A-79 added; O-146, O-168, O-175,
    O-192, O-193, O-235, O-284 and O-329 updated.

- **Business Renters slice 1: foundations (7 Nov, Abhi's go).** Migrations
  0052 and 0053: a Renter's kind (person by default, fixed once made),
  business columns (ABN with its checksum, contact email required),
  organisation_drivers (RLS forced, never deleted), rentals.driver_id and
  possessions.driver_id (filled from the Renter for every person rental, so
  the code already deployed keeps working), retention counting driving.
  Booking checks split into Renter and driver checks (packages/core). Every
  "who drives" use now reads the driver; money, signing and lists stay on
  the Renter. CLAUDE.md rule 15 and Terminology updated. Nothing visible.
  - Deep review, two checkers: five findings confirmed, none reachable yet,
    all fixed with tests: a finished rental's driver can't change; a link
    can't be removed while a booking or car out names the driver, and a car
    goes out only to a current driver; a Renter with a current link can't be
    archived (no endless retention hold); two-connection lock tests; the
    handover re-reads the driver under its lock.
  - Also fixed: the overdue browser tests dated their charges on the UTC
    date, failing every evening after 4 pm UTC (a day behind Perth).
  - Abhi decided: a business with current drivers is kept past seven years;
    a business rental's damage records follow the business's clock.

- **Late-car fix (8 Nov, Abhi's go; find-a-car decision 5).** A car still
  out past its return date can't be booked for any dates until it's back:
  checked in the app (findNewHoldClash, clear "still out" message with a
  link to the late rental) and by a database trigger on car_holds (0054),
  which raises the no-overlap rule's own error so the code deployed before
  it shows its "booked just now" message. Bookings made before the car went
  late are kept and stay editable. Needs attention says "Car still out" on a
  pickup waiting on a late car. Deep review, two checkers: four findings,
  all fixed or noted (deploy-window wording, swap tests, test dates that
  would have expired in 2034, a millisecond clock gap noted). Test sheet
  rows O-489 to O-491.

- **Business Renters slice 2 (8 Nov, Abhi's go).** Adding and editing a
  business (Person or Business choice, ABN checked), the business page with
  its tabs (Overview, Drivers, Rentals, Money, Details, Notes, Log), adding
  and removing drivers (existing or someone new, privacy notice emailed or
  a "give them the notice" card), a driver's Drives for and Cars driven,
  Businesses and Drivers filters, search by ABN and contact, the export
  (Kind, Legal name, Paid by) and "everything we hold" for both. Friendly
  messages for the database refusals. Demo business Acme Rides. No
  migration. A business can't be booked yet (slice 3). Deep review, two
  checkers: nothing serious; six small findings all fixed with tests (no
  licence or scans on a business, crossed-add lock, driver privacy notice
  result, newest rentals kept on big businesses, export Owing stays a
  number, plain Log wording). Test sheet rows O-492 to O-510; O-148,
  O-227, O-392, O-395, O-412, O-466, O-483 and O-486 updated.

- **Business Renters slice 3 (8 Nov, Abhi's go).** Renting a car to a
  business: New rental offers businesses with a driver picker (or "driver to
  be named"), Name/Change driver on a draft or booking, a Business rental
  contract template kind (migration 0055) signed by an authorised person
  (name, position, authority tick), handover/return/swap signed by the
  driver, report copies naming the driver and business, the driver's own
  copy of what they sign (migration 0056, Abhi: yes), damage page names the
  driver, strip New rental and Driver column. Deep review, two checkers,
  twice. First round: one serious bug (driver could be changed while a
  handover was open, so the car went out in another driver's name over the
  first driver's signature) plus six small ones, all fixed with tests.
  Second round: nothing serious; eight small ones fixed, including an older
  bug where cancelling a swap at the moment it was signed could overwrite
  the signature, and a naming-vs-handover deadlock. Test sheet rows O-511 to
  O-528 and A-80; O-227, O-495 and O-509 updated.

- **Business Renters slice 4 (9 Nov, Abhi's go).** Changing a business's
  driver while the car is out: Change driver on the rental, three steps on
  the phone (who and why, check-in that survives poor signal, both drivers
  sign), the old driver's possession ends and the new one's starts at the
  same instant, "Who had the car" on the rental, two reports emailed to each
  driver, the business and the Operator; return and swap now take their
  signer from the possession records. Migrations 0057 (driver changes),
  0058 (completion guards, reasons cleared at retirement), 0059 (copied
  damage marks name their mark), 0060 (start rules' lock mode). Choice made
  for Abhi: the business needn't approve a change in advance. Five review
  rounds, two checkers each. Fixed along the way: deadlocks between driver
  changes, swaps, bookings, photo uploads and damage records, then the cause
  (the app now locks rows FOR NO KEY UPDATE, with one written lock order and
  a lint rule); a bond that could be recorded twice or paid twice; links that
  could outlive an archive or email change; a Stripe refund arriving long
  before its payment being lost; and an older bug where cancelling a swap as
  it was signed overwrote the signature. Decided with Abhi 9 Nov: from here,
  only clashes that lose or change money or data are fixed at once; the rest
  wait for the pre-launch whole-app review (docs/launch-checklist.md). Test
  sheet rows O-529 to O-538.
- **Business Renters slice 5 (9 Nov, Abhi's go).** Business money documents:
  invoices, receipts and credit notes addressed to the business (legal name,
  trading name, ABN, attention of the contact, address) with each line
  naming the car and the driver who had it; a statement for the whole
  business across its cars (Money tab, emailed to the contact, kept with its
  fingerprint, not a tax invoice); the business Money tab (how it pays,
  bonds, latest invoices); Owing across cars on the strip and "across N cars"
  on the Renters list; a sole trader's ABN on a person. Migrations 0061
  (statements belong to a business) and 0062 (a retired business's
  statements are binned with it). Two review rounds, two checkers each.
  Fixed: statement Charged/Paid now match the Money tab (a refund had been
  counted as a charge); car headings name only that period's cars and
  drivers; a failed email no longer makes a second statement; no statement
  for an archived business. Choice made for Abhi: statements go at
  retirement with the business. Test sheet rows O-540 to O-555 (O-333,
  O-337, O-496 updated).
- **Phase 4 slice 5: weekly debits (9 Nov, Abhi: "yes go with your
  recommendation").** Each long-term rent week is debited from the
  Renter's bank (BECS) by a nightly run (18:00 UTC), from the second week,
  with crash-safe recovery (same Stripe request key, looked up after 23
  hours, otherwise "not sent"). Abhi's change: every one-off charge
  defaults to "Invoice only, don't debit"; per charge it can instead go
  with the next weekly debit, be taken now, or be split over 2 to 12 weeks
  (the default is a setting in Settings → Payments). Pause/Resume per
  rental, debit list on the Stripe card, debit warning on Record payment,
  Stripe's lines can't be reversed by hand, a business's debits pending
  across its cars, 30 days' notice for a rate rise to a direct-debit
  Renter (a rise signed late moves its start). Migration 0063. Two
  checkers, two rounds. Fixed: Take it now could debit a reversed charge;
  a late-signed rise could clash with or override a later signed rate; a
  debit marked not sent that Stripe in fact took was never recorded;
  recovery could re-send after a pause or suspension; the signing check
  now runs under the rental lock. Rest on the launch checklist ("Weekly
  debits leftovers"). Not yet tried against Stripe: Abhi's sandbox full
  cycle (three event types to add to the connected-accounts destination
  first). Test sheet rows O-556 to O-571 (O-307, O-309, O-326 to O-328,
  O-331, O-343, O-347, O-348, O-549 updated).
  - Set up by Abhi on 10 Nov 2026: the sandbox had only the platform
    destination, so Renter payment news from businesses' accounts never
    reached the dev site. He added "Fleet dev connected events"
    (Connected accounts, thin, Webhook endpoint at the dev site's
    /api/stripe/events) with all 14 v1 events the app handles (Checkout
    x4, mandate.updated, payment_intent x3, refund x3, dispute x2,
    account.application.deauthorized), its signing secret in Bitwarden and
    as STRIPE_CONNECT_WEBHOOK_SECRET in the web project (Production and
    Preview). He also added v2.core.account.closed to the platform
    destination (5 events).
  - Sandbox run by Abhi, 11-13 Nov, on a fresh business "Debit Test 2"
    (demo data, Stripe connected and Ready): Renter set up a direct debit
    on Stripe's page; "Take it now" $10 went pending → Paid with Stripe's
    fee ($0.40), a payment line and receipt, no Reverse on it; a failing
    account (111111113) gave Failed "The bank account is closed" and the
    direct debit Cancelled by the bank; after a new direct debit, the debit
    run (Run in Vercel) took exactly this rent week ($420), cleared, receipt
    issued, older weeks and the $10 untouched; a second Run took nothing.
    Still to try: a disputed debit, the over-BECS-limit code.
  - Found on the way (11 Nov) and fixed the same day after two reviews:
    on the dev site since 5 Nov, database transactions weren't held on one
    connection (two copies of the database driver shared one pool), so a
    business's work wasn't all-or-nothing and could run untagged; it
    showed as demo data failing on a bond (RLS 42501). Fix: pools per
    driver copy, a start-up transaction self-test, a regression test (main
    a938de8). Dev data only; production must start on a fresh database.
    Also found: Stripe "Remove account" sends no event, no way yet to
    connect a different account, a brief "limited" after onboarding,
    admin always shows "Stripe not ready" (all on the launch checklist).
  - Abhi's question (12 Nov): what stops a business silently debiting
    small amounts? Plan approved 12 Nov with a 3-day notice period:
    docs/plans/one-off-charge-notice.md (every one-off charge invoiced and
    emailed at once, debited no sooner than 3 days later). Built 12-13 Nov
    (migration 0064): every one-off charge gets its own invoice emailed at
    once (business can't switch it off); a debit needs a notice that states
    the exact terms (plan, weeks, window "on or after X, no later than X+7"),
    recorded in debit_notices; any plan change voids it and re-emails; a
    lapsed notice is re-given; invoices go without a debit line when Stripe
    or the direct debit isn't usable; automatic emails capped at 2 per
    plan; a refused one-off part never stops the week's rent debit; the
    database refuses any one-off part outside a valid notice. Three review
    rounds, two checkers each (blockers fixed each round: plan changes
    reusing old notices, debits after the stated date, disconnected Stripe
    blocking invoices, clock drift blocking rent, nightly re-email loops).
    Choice made for Abhi: slice 6's "Debit what's owing now" never takes a
    one-off charge before its notice date. Leftovers on the launch
    checklist. Test sheet rows O-572 to O-577; O-326, O-331, O-332, O-334
    (retired), O-340, O-343, O-560, O-562, O-563, O-567 updated.

- **Database transactions held together (11 Nov 2026, approved by Abhi).**
  The dev site's demo data stopped on "Rentals that are out now" with a
  row-level security refusal on bonds. Cause: since 5 Nov the start-up
  login check made the shared database pool with its own bundled copy of
  Neon's driver, which the pages' Drizzle didn't recognise, so their
  transactions weren't held to one connection. Fixed: pools are kept per
  copy of the driver; the start-up checks use their own connections and
  close them; each app now refuses to start if a transaction's statements
  don't all run in one transaction with the business set
  (docs/runbooks/database-roles.md). A test runs Neon's real driver
  through a local relay. Dev data only, nothing notifiable
  (docs/legal-notes.md). Demo rentals booked without a bond by the failed
  presses stay as they are; add demo data on a fresh business to see the
  whole set.

- **GitHub branch review (10 Dec): main is the source of truth again.**
  - The roadmap update from 23 Nov (`claude/compassionate-albattani-mdnp3i`)
    is in main.
  - The checks on main had been failing since 15 Nov, on every branch alike:
    two tests were tied to the calendar, not broken code. A business signing
    link lasts a week and the database checks it against the real clock, but
    the test sent it on the fixed day 8 Nov; and a return "30 days ago" kept
    for "1 month" only holds in a month longer than 30 days. Fixed in the
    tests only (product code was right); checks on main are green again.
  - The five Renovate updates (dotenv, jscpd, Node.js pin, `@types/node`, lint
    and type tooling) are merged, each as its own commit. They had all been
    waiting on those failing checks. Everything passes on the combined result,
    including both builds.
  - Still to do on GitHub: delete the merged branch
    `claude/compassionate-albattani-mdnp3i` (this session can't delete
    branches). Renovate removes its own merged branches.
  - Decision for Abhi: `@types/node` is on the Node 26 line but we run Node
    24, so the type hints could allow something Node 24 doesn't have. See
    Open items.

- **Brief for a money review and the slice 6 refresh (10 Dec)**
  (docs/plans/fable-money-review-brief.md): three separate sessions, docs
  only, each saving as it goes. A: Stripe and debits. B: ledger, invoices and
  bonds. C: slice 6 plan stress-tested, then Abhi's decisions one at a time.
  Written so Abhi can start each from his phone. Nothing is built; slice 6
  still waits for his approval.

- **Money review A: Stripe and debits (10 Dec)**
  (docs/reviews/2026-12-money-review-A-stripe-debits.md, on branch
  `ccr-46704b59-jjyhfo`, docs only, nothing built). All ten steps done:
  a map of a debit's life for slice 6 to build on, the 44 known leftovers
  triaged (20 must be settled before slice 6), and 11 new findings: 2 High,
  1 Medium (each confirmed by two independent checkers), 6 Low, 1 Note, 1
  Question. No way found to take or record money twice, or to cross
  businesses; the 184 existing debit, Stripe and database tests pass.
  - A-05 (High): a week that needed no debit stays open for 7 days, and a
    later charge marked "Invoice only, don't debit" is debited as rent with
    no notice.
  - A-01 (High): a debit Stripe did not answer is never asked for again
    (the run is every 24 hours, the limit is 23), never retried, and nobody
    is told.
  - A-02 (Medium): the nightly run can be cut off or missed with no alert.
  - Stripe's and Vercel's web pages were blocked in the session, so some
    facts are marked "unverified"; nine things need the Stripe sandbox
    (list at the top of the review).
  - New items on docs/launch-checklist.md ("Money review A") and
    docs/legal-notes.md. No test checklist rows: no feature, screen, field
    or button changed.
  - Abhi's answer (10 Dec): a weekly debit only collects what it says it
    is for. Fix plan written for his approval:
    docs/plans/money-fixes-before-slice-6.md (four parts: the cap measured
    per charge and a skipped week closed; an hourly follow-up that asks
    Stripe again; run records and wider alerts; a disconnected account's
    waiting debits closed with a to-do). His test checklist was read
    first: no Issues reported.

- **Money fixes before slice 6 (10 Dec)**
  (docs/plans/money-fixes-before-slice-6.md, approved by Abhi 10 Dec: "Do
  everything you recommend"; hand payments count against the oldest
  charge first). Built on branch `ccr-46704b59-jjyhfo`, **merged into main 10
  Dec with Abhi's say-so ("Ok do that") and live on the dev site**: CI
  passed on main, then the four database updates (0065 to 0068) ran on
  the dev database and both apps were deployed. Four parts:
  1. **A debit only collects what it is for (A-05).** Each part of a
     debit (the week's rent, each one-off charge or instalment) is
     measured against what is still owing on that charge. A week or
     charge with nothing owing is closed as "Not debited" with the
     reason, so a later charge can never ride on it. Money already on
     its way makes a part wait; it is never taken short. The plan-change
     message no longer says a debit may be "less".
  2. **A debit Stripe did not answer is asked again (A-01).** A new
     follow-up job runs six times a day (the Vercel plan allows a job
     once a day, so six entries; hourly later), asks Stripe again with
     the same key inside 23 hours, and first re-checks the rental, the
     direct debit and that the money is still owing. Stripe calls from
     jobs stop after 20 seconds and one retry. One debit that cannot be
     read no longer stops the rest.
  3. **A run tells AGS when something did not work (A-02).** Every
     scheduled run is recorded (new "job runs" table, reached only
     through three database functions). A daily check at 5am Perth
     emails AGS when a run did not finish or never started. The debit
     run checks its clock between rentals; what it did not finish, the
     follow-up finishes. Debit problems (no answer, not sent, could not
     be read, does not match Stripe, refused then paid, a one-off part
     refused) go in the alert, by our IDs only.
  4. **A disconnected Stripe account (W5, W8).** Its waiting debits are
     closed as failed ("Stripe was disconnected before we heard back"),
     listed under Settings → Payments "Debits to check", each opening
     its rental, and AGS is emailed. An archived business gets no new
     debit.
  - Reviewed as money: each part read by a separate reviewer and every
    finding checked by two independent checkers; each bug fixed has a
    test that fails without the fix. No way found to debit twice or lose
    a debit; the findings (5 in parts 1 and 2, 15 in parts 3 and 4) were
    all "late, shown wrongly or not told", and are in the plan's "Review"
    notes.
  - Found in the review and not fixed then (there before this slice): a
    bond being paid by bank debit when Stripe is disconnected stays "on
    its way" for ever and cannot be recorded by hand. Fixed 11 Dec: see
    "A bond payment under way when Stripe is disconnected" below.
  - Not done, on docs/launch-checklist.md ("Left over from the fixes"):
    automatic retry of a "not sent" debit (slice 6), hourly follow-up, a
    "Checked" tick for "Debits to check", clean-up of the job runs
    table, an outside heartbeat monitor.
  - Legal: docs/legal-notes.md ("Money fixes before slice 6"); the
    lawyer is asked to confirm the three rules for which charge a
    payment counts against.
  - Test checklist: five rows updated and set back to "Not tested"
    (O-343, O-362, O-557, O-563, O-571) and six added (O-578 to O-583).
    None can be tried on the dev site until the branch is merged.
  - Browser tests in a cloud session: the project's Playwright wants
    its own Chromium build, which a session does not have. Point it at
    the session's Chromium with PLAYWRIGHT_BROWSERS_PATH set to a folder
    holding links named as that build (chromium_headless_shell-1194),
    not by installing browsers.
- **A bond payment under way when Stripe is disconnected** (plan:
  docs/plans/bond-at-stripe-disconnect.md, approved by Abhi 11 Dec 2026
  with database update 0069). Built and reviewed on branch
  `ccr-46704b59-jjyhfo`, then merged into main on 11 Dec 2026 (Abhi:
  "Yes"). GitHub's checks and "Migrate and deploy" both passed, so
  database update 0069 has run on the dev database and the fix is on the
  dev site.
  - Before: such a bond showed "on its way" for ever and the app refused
    a hand entry for it. Now, when a business's Stripe account is
    disconnected, each unfinished bond payment is closed (straight away,
    and again by the debit follow-up as a safety net): a bank debit that
    was clearing becomes failed with our own reason; a Stripe page that
    was open, or finished with nothing recorded, gets the new status
    "Stripe was disconnected". Nothing is put on the bond. The business
    is told to check it in Stripe and can record the bond by hand.
  - Screens: rental Bond card (note, with "check after [time]" while a
    cut-off page can still be paid), the bond payment's row on the
    rental, Settings → Payments "Payments to check" (was "Debits to
    check"; lists bonds too), the Renter's link page.
  - Migration 0069: page status "disconnected"; the status rule allows
    it only for a bond page of a disconnected account with no payment
    recorded; the follow-up's look-up also finds bond payments and pages
    (with read access of its own to the pages table).
  - Differences from the plan are in its "As built" section: a page that
    was only opened is not called a payment under way (to the business
    or the Renter); the alert email is headed "A payment needs
    checking"; the Renter's "everything held" download no longer shows a
    closed payment as "Failed" with our code.
  - Reviewed as money: a separate reviewer, then every finding checked by
    two independent checkers. No way found for a bond to be held twice or
    lost. Seven findings (wording, logging, the Renter's download, test
    gaps); all fixed with tests except one that is correct as it stands.
    The fixes were then read again by a separate reviewer: five smaller
    points, all fixed, one by taking out a shortcut added in the first
    round (see the plan's "Review" and "Second look").
  - Legal: docs/legal-notes.md (what the Renter is told; the Renter's
    own copy of their records). Launch checklist: three items added for
    slice 6 and "connect a different Stripe account".
  - Test checklist: O-580 and O-362 updated and set back to "Not
    tested"; O-584 to O-587 added.
  - Noticed, not changed (not part of this work): the browser test
    "filters by status in plain words" (renter-pages) fails when every
    web browser test runs in one go on one machine, because by then the
    "Renting now" list is two pages long and the Renter it looks for is
    on page 2. It passes on GitHub, which splits the run in three. The
    test should search for its Renter first. In one of two such full
    runs the accessibility check on Needs attention (overdue test) also
    failed once, finding no page title in the moment after a filter
    change; it passes when run again. Both are worth a small fix of
    their own.
  - Noticed, for money review package B: three look-ups in the payments
    code pick a record by its ID alone and lean on the database's wall
    between businesses instead of also naming the business (rule 1).

- **Money review B: ledger, invoices and bonds (11 Dec)**
  (docs/reviews/2026-12-money-review-B-ledger-invoices.md, on branch
  `ccr-46704b59-jjyhfo`, docs only, nothing built). All ten steps done.
  Proved from a throwaway database built from the real update files: no
  app login can change or delete a ledger line, bond entry or issued
  document; numbers cannot skip or repeat; every money table has its
  business with the lock on and forced; Admin is granted nothing on
  them. The 662 existing tests in the area pass (493 pure logic, 83
  database, 86 app). 12 findings: 2 High and 3 Medium (each confirmed by
  two independent checkers; ten checks, none refuted), 4 Low, 3 Notes.
  - B-01 (High): reversing a credit that already has its credit note
    jams that rental's paperwork for good (the app plans an invoice, the
    database refuses a reversal on an invoice); the screen still says
    saved. Proved with a throwaway test run, deleted afterwards.
  - B-02 (High): the nightly document catch-up stops for a whole
    business at the first rental that fails, and it is the only thing
    that issues the night's weekly rent invoices.
  - B-03 (Medium): Overdue ignores direct debits (money on its way shows
    as overdue; a failed debit is not overdue at once). Promised for
    slice 5, assumed by the slice 6 plan, not built.
  - B-05 (Medium): after a failed debit then a paid one, Overdue counts
    the days from the wrong week.
  - B-04 (Medium): a hand charge can be dated any day, past or future.
  - Still open from 4 Nov, re-checked: A4-9, A4-10/G3-4, G3-6.
  - New items on docs/launch-checklist.md ("Money review B") and
    docs/legal-notes.md. No test checklist rows: no feature, screen,
    field or button changed. Abhi's test checklist was read (11 Dec):
    no Issues and no notes.

- **A credit taken back, and the nightly paperwork (11 Dec)**
  (docs/plans/credit-taken-back-and-document-catch-up.md, approved by
  Abhi 11 Dec with database update 0070). Built and reviewed on branch
  `ccr-46704b59-jjyhfo`, then merged into main on 11 Dec 2026 (Abhi:
  "Yes"). GitHub's checks and "Migrate and deploy" both passed, so
  database update 0070 has run on the dev database and the fix is on the
  dev site. Fixes B-01, B-02 and B-08 of money review B.
  - Part 1 (B-01): a credit reversed after its credit note now gets an
    invoice for the same amount and GST, naming the credit and its
    credit note; the rental's later documents are no longer stuck.
    Database update 0070 replaces one database function (no table or
    row changes): an invoice carries charges and credits taken back, a
    credit note credits and charges taken back, a receipt a payment.
  - Part 2 (B-02): the nightly catch-up handles each rental on its own,
    longest wait first; a failure is logged (IDs only) and skipped, the
    business is still reported as failed so AGS is emailed, the clock is
    checked between rentals, and documents issued before a failure are
    still emailed.
  - Part 3 (B-08): after a charge, payment or reversal the message says
    "Its invoice (receipt, paperwork) could not be made just now; it
    will be tried again tonight." when its own document is still to
    come, or "Other paperwork for this rental could not be made …" when
    something else for the rental is.
  - Review: a separate reviewer, then two independent checkers on every
    finding; nothing refuted, no High. Two faults in Part 3's message
    were fixed (it could name the wrong document), with tests. Left
    open on docs/launch-checklist.md: the one-off charge notice run has
    the same shape B-02 had; the amount put back is collected by hand
    until slice 6; the accountant's view on the document's title.
  - Checks: 1,900 automatic tests pass; typecheck, lint, duplicates,
    format, both builds; 27 browser tests for money pages.
  - Test checklist: new rows O-588 and O-589; O-326, O-327 and O-328
    updated and set back to "Not tested".
- **Overdue that knows about direct debits (11 Dec)**
  (docs/plans/overdue-and-direct-debits.md; money review B-03 and B-05).
  Approved by Abhi, built on the branch `ccr-46704b59-jjyhfo` and, on
  his say-so, merged into main on 12 Dec. No database update.
  - What changed: money a direct debit is collecting, or a charge booked
    for a debit the Renter was emailed about, is no longer shown as
    Overdue; a debit that fails is Overdue the same day; after a missed
    week and a paid week, the missed week is the one named late. Home,
    Needs attention, the Renters list badge, the Renter and business
    pages and "Owing since" all read one answer, from the same facts the
    debit run uses (`apps/web/src/lib/debits/debit-facts.ts`). The debit
    run itself behaves as before.
  - Review: a separate reviewer, then two independent checkers on every
    finding; all seven confirmed, no High. Four fixed with tests: a
    charge paid by hand while a debit was on its way could show as
    overdue; a debit the bank took back (a dispute) was counted from the
    wrong day; a debit clearing between two reads could show as overdue
    for one page load; an export of every Renter named every rental. A
    second reviewer then read the fixes and found one more case (a lost
    dispute on one part of a split could hide a shortfall), fixed with a
    test that reproduces it.
  - Left open on docs/launch-checklist.md ("Money review B"): **for
    Abhi to decide before slice 6**, whether a payment by hand may name
    the charge it is for (today it always pays the oldest charge, so cash
    for a new invoice while an older split is running leaves the new
    invoice showing as overdue); "a debit failed" is kept per charge, not
    per dollar; slice 6 must act on Overdue under the rental's lock.
  - Checks: 1,941 automatic tests pass; typecheck, lint, duplicates,
    format, both builds; 127 browser tests (Overdue, weekly debits,
    Renters, Renter and business pages, rental money pages, demo data,
    accessibility, download size).
  - Test checklist: new rows O-590 to O-594; O-471, O-475, O-485 and
    O-553 updated and set back to "Not tested".

- A payment entered by hand can say which charge it is for (12 Dec;
  docs/plans/hand-payment-names-its-charge.md, approved by Abhi 12 Dec).
  **Merged into main on 13 Dec 2026 (Abhi: "Yes").** CI passed on main,
  database update 0071 (a new table) ran on the dev database, and both
  dev-site deployments completed.
  - "Record a payment" on a rental lists what is owing, to tick. Ticked
    money pays the ticked lines first (oldest ticked first); what they
    cannot take, and any payment with nothing ticked, pays the oldest
    charge first as before. The Amount follows the ticks, and one line
    says what the payment will do.
  - The debit run, Overdue and "Owing since" all count a ticked payment
    for what it was ticked for: cash for a toll no longer shrinks the
    week's debit, and an invoice paid on time in cash is not shown as
    overdue.
  - The payment's row says "For: ...", its receipt "Payment for: ...",
    and both statements say it beside the payment. The demo data has one
    (R02's cleaning, paid in cash).
  - Review: a money reviewer, a tenancy reviewer, then two independent
    checkers on every finding. The money review found a real fault in
    the first build (ticked money could end up on a charge nobody
    ticked when earlier unticked cash had part-paid a ticked one), and
    a second one after a debit the bank took back. Both fixed, with
    tests; the first needed a small change to the shared sums in
    packages/core (the plan had not expected one; with no ticked
    payment the sums are as before). The database got one more guard.
    **The second round of checking then found three more small cases**
    (the total owing was right, but in rare cases the debit run counted
    ticked money against a different charge than the business's screens
    did). They shared one cause: the app worked out afresh, on every
    read, how much of a ticked payment went to each line. Abhi approved
    the sounder design on 12 Dec ("Yes, record it"): **how much of a
    payment went to each ticked line is now written down as the payment
    is saved and only read back afterwards.** The new table holds those
    amounts (the plan had said none); the business still only ticks. The
    shared sums in packages/core are back to exactly what is on main.
    Rebuilt and tested the same day.
    **A third round of checking, by two fresh independent checkers with
    about 4 million made-up ledgers of their own, found the rebuild
    sound.** Two small faults were found and fixed with tests (the debit
    run's reading could depend on the order the database returned rows
    in, when two debits for one charge were both taken back; and a
    database rule compared clock times where it now checks which
    transaction wrote the payment), and a further independent checker
    then found both fixes sound. The one thing left was **decided by Abhi on 13 Dec ("Ok") and built
    the same day: a debit never takes more for a charge than "Record a
    payment" shows owing on it.** It only matters after a bank takes a
    debit back (a lost dispute): until then the nightly debit run could
    debit a charge for more than the list showed, even one ticked and
    paid (no worse than main, where it already happened for cash with
    nothing ticked). No database update. A rental that never had a
    debit taken back is debited exactly as before. **Two independent
    checkers reviewed this last change (13 Dec) and found no fault in
    the code**: one with about 6.1 million made-up ledger states of its
    own, one with the real debit run against a real database in 15
    scenarios. What they found was wording in the documents (now exact:
    the rule holds as a debit is made; a debit recorded that never
    reached the bank is given up, not sent for more than the list
    shows) and two ways to make the tests stronger, both done. Known
    limits are in the plan's "Review of the build" and on
    docs/launch-checklist.md.
  - Checks: 2,046 automatic tests pass; typecheck, lint, duplicates,
    format, both builds; 255 web browser tests in CI's three groups
    (one Overdue browser test failed once on its accessibility check,
    "page has no title", and passed when its group was run again; on
    the launch checklist).
  - Test checklist: new rows O-595 to O-603; O-278, O-327, O-335,
    O-337, O-475, O-548 and O-594 updated and set back to "Not tested".
  - The mockup ("Record a payment: what is it for?") was made first but
    the form was coded in the same sitting, before Abhi had seen it.

- **Slice 6 plan stress-tested and rewritten (13 Dec; Package C of the
  money review brief). Documents only; nothing built.**
  - Workings: docs/reviews/2026-12-slice-6-stress-test.md. The plan:
    docs/plans/phase-4-slice-6.md, now "failed payments and money
    owing", built in six steps (foundations; telling people; the second
    try; "Debit what's owing now"; the Owing list; the late fee).
  - Checked: the old plan against today's code (20 places it no longer
    fitted), everything the two money reviews left for slice 6,
    Stripe's own pages on failed bank debits, the law (late fees,
    chasing money, notices), and the design with 66 worked scenarios.
  - Findings in today's app: 2, both Medium, each confirmed by two
    independent checkers. S6-01: the app looks for the wrong Stripe
    codes for "over your Stripe limit" (fixed in step 6a). L-01: an
    ongoing weekly rental to a person may be a regulated consumer
    lease since June 2023 (for the lawyer before launch).
  - Changed from the outline of 3 Nov: no holiday calendar (working
    days; the chosen library's data licence is not allowed by rule 32
    and state holidays do not stop a bank debit); only one bank reason
    gets a second try; the late fee only where the Renter's bank was
    the reason. docs/plans/phase-4.md and docs/design/06-money.md
    corrected. Slices 7 and 8 each got a short "Checked against slice
    6" section; neither was rewritten.
  - Legal: docs/legal-notes.md ("Slice 6 plan"); gates on
    docs/launch-checklist.md ("Slice 6 plan, stress-tested").
  - Could not be read (sites refused): the bank debit scheme's own
    rules, the penalty cases, the tax office's rulings. Marked
    "unverified".
  - Pushed to the working branch `ccr-46704b59-jjyhfo`, not main.
- **Slice 6 step 6a: foundations for failed payments (13 Dec; plan
  approved by Abhi 13 Dec).** Nothing new for a business to see except
  clearer failure wording; no Renter is emailed and no debit is made
  differently.
  - Plan and what was built: docs/plans/phase-4-slice-6.md ("What 6a
    built"). Database update `0072_debit_tries_and_failure_facts`.
  - A failed debit's reason is read from one table of Stripe's real
    codes ("whose failure"), in plain words; the Settings → Payments
    reminder follows Stripe's two real limit codes (finding S6-01).
  - Kept for each debit: how a failure arrived (Stripe refused, the bank
    reported, ours, or not known), and the time Stripe says it cleared
    or failed. A payment's ledger line is dated the day Stripe says it
    cleared. The failure code is logged, as a code only.
  - A debit "not sent" must be final before anything could try again,
    and follows Stripe if Stripe has it after all.
  - Each part of a debit has a try number and kind (the database's
    rules for re-sends and second tries are in; nothing uses them yet).
    Parts are counted as parts everywhere. A one-off debit re-checks
    the rental is open under its lock.
  - The many-ledgers test now makes failed, pending and second-try
    debits and Stripe refunds.
  - Review: three reviewers, every finding checked by two independent
    checkers. No blocker; one must-fix and thirteen smaller ones fixed
    with tests; the rest on docs/launch-checklist.md ("Slice 6 step
    6a").
  - Legal: docs/legal-notes.md ("Slice 6 step 6a"); nothing new to
    disclose.
  - Test checklist: new rows O-604 to O-607; O-556, O-557, O-566,
    O-568, O-579 and O-586 changed and set back to "Not tested".
  - Put on main 13 Dec on Abhi's say-so. The first check run on
    GitHub failed on an older test (ledger: "the daily run visits every
    business…"): it counted what a second rent run added across every
    business in the shared test database, so rentals other test files
    added in between failed it. Proven a fault in the test, not the
    app (with every test finished, a second run adds nothing). The
    test now reads a business only it writes to, and proves the run
    added that business's second week. Code smell flagged: test files
    share one database and run side by side, so any test that reads
    across businesses can be tripped the same way.
- **Slice 6 step 6b, part 1: telling people about a failed payment
  (13 Dec; Abhi's go-ahead 13 Dec).** On the working branch
  `ccr-46704b59-jjyhfo`, not main yet.
  - Plan and what was built: docs/plans/phase-4-slice-6.md ("What 6b
    built, part 1"). Database update `0073_failure_notices` (not applied
    anywhere until merged to main).
  - When a debit or a bond payment fails, or a direct debit ends, the
    app writes a notice in the same step. The follow-up job (six times a
    day) emails the business (one email per run, any hour) and, only
    where the Renter's bank was the reason, the Renter (one per rental;
    7:30am to 9pm on the business's clock, from 9am at weekends; at most
    3 in 7 days and 10 in 30).
  - Each email goes once: a notice is taken before sending and marked
    after; a send that fails is tried for 3 days, then says "gave up".
  - The Renter is not emailed, and the screens say why, when: debits
    are paused, there is no email address, the business has no phone or
    email in Business details, the money was paid another way, or a new
    direct debit is already in hand.
  - Needs attention: an Overdue line says why its debit failed and what
    happens next; new red lines "Refused: over your Stripe limit" and
    "Direct debits ended". The rental's Money tab says the next step
    and where the Renter's email stands, with the Renter's phone.
  - A debit cancelled in the business's own Stripe account is heard at
    once and reads "Cancelled in Stripe, so nothing was taken".
  - Review: three reviewers, every finding checked by two independent
    checkers. Nothing moved money wrongly. Every confirmed finding
    is fixed with a test (the list is in the plan); the rest are the plan's
    own choices or known limits, on docs/launch-checklist.md ("Slice 6
    step 6b, part 1").
  - Legal: docs/legal-notes.md ("Slice 6 step 6b, part 1"): the emails
    are service messages, not marketing; hours and limits follow the
    regulators' debt collection guideline; for the lawyer, whether the
    limits should be per person and the public-holiday hours.
  - Test checklist: new rows O-608 to O-616; O-557 and O-591 changed
    and set back to "Not tested".
  - Code smells flagged, not fixed: three readers in
    `renter-payment-records.ts` (`recordBondPayment`,
    `applyMandateStatus`, `isMandateKnown`) rely on the database's own
    tenant rule without also naming the business in the query; the
    badge "Cancelled by the bank" shows even when Stripe or a failed
    set-up check ended the direct debit; `attention-row.tsx` keys line
    parts by their text.
- **Slice 6 step 6b, part 2: recording and ticking off a failed payment
  (13 Dec; Abhi's go-ahead 13 Dec).** On the working branch
  `ccr-46704b59-jjyhfo`, not main yet.
  - Plan and what was built: docs/plans/phase-4-slice-6.md ("What 6b
    built, part 2"). Database update `0074_payment_checks` (not applied
    anywhere until merged to main).
  - "Record this payment" beside a failed or closed debit or bond
    payment on the rental's Money tab: opens the usual form with that
    debit's charges still owing already ticked, ties the entry to the
    payment (recorded once), and offers "In Stripe: it shows as paid in
    my Stripe account", which keeps the payment's own method and
    amount. The row then says who recorded it and when.
  - Settings → Payments → "Payments to check": each row has "Checked"
    (asks first; who and when are kept; no un-tick), the list is paged
    25 at a time, and a row recorded from its rental leaves by itself. A
    Stripe page the Renter can still pay on says when it can be ticked
    off.
  - A part left out because its charge's earlier debit was taken back
    by the bank says so, not "Already paid".
  - Changed from the plan, to tell Abhi: a small table instead of two
    columns on payments; 25 to a page, not 50; a cut-off Stripe page
    gets "Checked" only (its bond is recorded as bond received first);
    a debit "Not sent to Stripe" has no "Record this payment".
  - Review: three reviewers, every finding checked by two independent
    checkers. No way between businesses found. The findings confirmed
    are fixed with tests (the list is in the plan): chiefly a "not
    sent" debit that could have been counted twice, "Checked" on a
    Stripe page still payable, and the saved message vanishing.
  - Legal: docs/legal-notes.md ("Slice 6 step 6b, part 2"): "Checked"
    and "In Stripe" are the business's own statements the app cannot
    verify; for the Operator terms and help text.
  - Test checklist: new rows O-617 to O-626; O-578, O-580, O-581, O-584
    and O-585 changed and set back to "Not tested".
  - Settings → Payments' JavaScript download limit raised from 350 KB
    to 395 KB on purpose (358 KB measured).
  - Code smells flagged, not fixed: other pop-ups lose their closing
    message when their button goes (a bond entry's "Correct", "Record
    bond received" once the bond is full, "Reverse", "Pause automatic
    debits"); on docs/launch-checklist.md.
- **Slice 6 step 6c, part 1 of 3: the second try and the re-send
  (19 Dec; Abhi: "Approved, go ahead and build part 1").** On the
  working branch `ccr-46704b59-jjyhfo`, not main.
  - Plan and what was built: docs/plans/phase-4-slice-6c.md ("What part
    1 built", "What the review found and changed"). Database update
    `0075_debit_retries` (not applied anywhere until merged to main).
  - When the Renter's bank does not pay a weekly or one-off debit and
    gives no reason, one second try is booked, the rental's own number
    of working days later (3 to start with), and made by the nightly
    run on its night as a new debit: never more than the first asked,
    never more than is still owing, never a third time. It waits while
    debits are paused or the business cannot debit, and lapses 7 days
    after its day.
  - A debit that never reached Stripe is sent again once, the night
    that is certain; the Renter is not told and nothing counts against
    them.
  - Settings → Payments: "Try a failed debit again after this many
    working days" (0 to 5; 0 turns it off; each rental keeps the number
    it was made with).
  - The rental's page, Needs attention and the business's email say
    the second try's day, what is holding it and what became of it.
    The Renter's email says "We will try again on or after [day], and
    will not start a new try after [day]", and names a one-off charge
    the try will not carry.
  - Choices made without asking, to tell Abhi: a week's rent on a
    second try goes by the app's clock; a booking the database refuses
    never undoes the failure
    being recorded; a one-off charge's own second try is also made on a
    rental not yet picked up; no second try is booked for a one-off
    charge's own debit that could never be noticed in time; the
    Renter's email wording above, per debit; when the Renter was told
    is kept by the database's clock.
  - Review: three reviewers (money, database and tenancy, wording and
    tests), every finding checked by two independent checkers. No way
    between businesses found, nothing critical or high. Confirmed and
    fixed with tests, chiefly: a booked second try is now stopped if
    Stripe later says the failed debit was paid or is on its way again
    (it could have been taken twice); AGS is told by name when a debit
    sent again and its first are both at Stripe; the Renter is still
    emailed when the try was made before their email could go; and
    nothing is promised on a screen or in an email that the night will
    not do.
  - Legal: docs/legal-notes.md ("Slice 6 step 6c, part 1"). For the
    lawyer before any live business: a second try on a new day, the
    failure email as the notice of that day for a one-off charge, and
    the email's wording. Known limits and what is put off:
    docs/launch-checklist.md ("Slice 6 step 6c, part 1").
  - Test checklist: new rows O-627 to O-635; O-557, O-559, O-571,
    O-579, O-591, O-606, O-608, O-609, O-612, O-613 and O-615 changed
    and set back to "Not tested". Found while writing them: Stripe's
    test bank account 111111113 fails as "account closed"; "the bank
    did not pay it" is 222222227 (O-591 and O-608 corrected), and
    Stripe does have test accounts for its limits (O-613 corrected).
  - **29 Dec: a second try waits for the Renter's email** (Abhi left
    the choice to the recommendation). It is made at the first nightly
    run after the Renter's email about the failure has gone, on or
    after its day; an email that ends unsent holds nothing up; no
    working direct debit still stops it at once. Held by the database
    too (0075, changed in place before it ran anywhere). Reviewed by a
    separate reviewer with two independent checkers per finding: no
    money fault; two wording faults found and fixed with tests (Resume's
    question, and the order of the direct-debit check). New row O-636;
    O-629, O-632 and O-634 changed. Known limits on
    docs/launch-checklist.md: a pause then a resume, about 10 hours
    between the last email of the day and the night's run, and the
    "new direct debit" wording.
  - **Merged into main 29 Dec** (19 commits, then 2). The first check
    run on GitHub failed in an older test (weekly debits, "the lock
    order"): a new second-try test ran the nightly job over every
    business in the shared test database, so it made debits in the
    business that file was using, with its own stand-in for Stripe. A
    fault in the test, not the app; the test now runs its own business
    only, and the second run passed with "Migrate and deploy". Nothing
    deployed in between. The same kind of fault as 13 Dec; three older
    tests can still do it (docs/launch-checklist.md).
  - Also fixed on the way: five browser-test patterns that failed in
    the last week of December, when next week's dates are written with
    their year.

## Next

**Money side first (Abhi, 9 Nov: "lets finish the money side"):** Phase 4
slice 5 (weekly debits) is live; next slice 6 (failed payments and
money owing), approved 13 Dec and built in six steps
(docs/plans/phase-4-slice-6.md): **step 6a (foundations) is built and on
main (13 Dec). Step 6b (telling people; recording and ticking off) is
built, reviewed and merged into main on 14 Dec 2026 (Abhi: "Yes").
GitHub's checks and "Migrate and deploy" both passed, so database
updates 0073 and 0074 have run on the dev database and step 6b is on the
dev site. Step 6c (the second try): its detailed plan
(docs/plans/phase-4-slice-6c.md) was approved by Abhi on 19 Dec 2026.
Part 1 of 3 (booking and making the second try and the re-send, the
setting, the wording, and the second try waiting for the Renter's
email) was merged into main on 29 Dec 2026 (Abhi: "do what you feel is
best then merge"). GitHub's checks and "Migrate and deploy" passed, so
database update 0075 has run on the dev database and part 1 is on the
dev site. Next: part 2 (two unpaid in a row stops the Renter's debits),
then part 3 (one email per Renter), each merged with Abhi's say-so.**
Then 7 (closing a rental: bond refund, closing statement) and 8
(profit per car, money on the dashboard), whose plans (5 Nov) still
need refreshing and his approval; each now lists where it no longer
fits slice 6. After that: Find a car, then condition
photos. Tolls (interstate) are put off to a later version.

**Standing instruction (Abhi, 8 Nov):** when a choice is obvious, go with
the recommendation without asking, and tell him what was chosen. Ask only
when a choice is a real judgement call for him. Also decided 8 Nov (Abhi:
yes): drivers get their own emailed copy of the handover, return and swap
reports they sign (pulls the `driver` email recipient forward from slice 5).

**8 Nov: two plans approved (all 20 decisions):** docs/plans/find-a-car.md
(dates first, free cars as photo cards, filters, showroom photos; also
fixes a car late back being bookable) and docs/plans/condition-photos.md
(free photo gallery at pickup/return, Optional/Required, albums). Mockups on
the design canvas (8 Nov). The late-car booking fix is live (8 Nov). Business Renters slices 2 to 5
are live (8-9 Nov), so business Renters is finished; next: Find a car with
his go, then condition photos. Decided 8 Nov: an
existing person added as a driver is emailed the privacy notice each time
(Abhi: yes). Also decided 8 Nov (Abhi: yes): a phone-only new
driver gets no details link until texting is built; the app asks for an
email (on the launch checklist).

**7 Nov: everything is on the dev site** (Abhi: "send all to the dev
site"): the overdue batch, no-underline links, cancelled bookings counting
as overdue, and the Cars and Renters pages (main fast-forwarded to 2bb3ec5).
**From 7 Nov we work straight off the dev site** (Abhi): changes go to main
after the full checks, with no branch preview first. Decided 7 Nov: the "Review what they sent" page keeps the licence number
the Renter typed, to check against their photo. Open questions for him: the
rego on the overdue line; "First rent"
repeating the weekly price on bookings. Then: business Renters
(docs/plans/business-renters.md, approved 7 Nov with all 11 decisions;
mockups approved 7 Nov; slice 1 on the dev site 7 Nov; slice 2 (adding
businesses and drivers, the screens) next with his go); B2 speed work; Phase 4 slices 5-8; his cosmetic
changes last.

**End of 6 Nov, pick up here:** live on the dev site: the new look
(slice 1), admin A1 to A8, the pointing-hand fix and the title bar no
longer drawing over the top bar. Checks are faster (web browser tests in
three groups, no slow library install): push to live about 8 minutes.
Waiting on Abhi:
1. Done 6 Nov: Vercel Authentication (Standard Protection) confirmed on
   both projects, so preview links need a Vercel sign-in. (Since 7 Nov
   changes go straight to the dev site instead.)
2. Go or wait on B2 (loading placeholders, faster tabs, speed reports).
3. His Operator app suggestions; the look slice 2 (dashboard, rental page);
   the nine improvements; the Phase 4 plans (slices 5 to 8).

**6 Nov, built with Abhi's go-ahead:** the new look's shared pieces and app
frames (look-and-feel slice 1) and his admin suggestions A1 to A8 (admin
home, search as you type, New Operator pop-up, business page tabs, paged
log, setup section, top bar stays put). Test sheet rows A-69 to A-76 and
O-442 to O-444. Still on hold until he says go: the Operator app's
dashboard and rental page restyle (slice 2), the nine improvements, and his
Operator app suggestions.

**Earlier on 6 Nov:** theme approved (direction A with B's navy
strip on a rental page, docs/plans/look-and-feel.md). Abhi is going through
the app for quality-of-life suggestions; **nothing is built until he says
go**. Waiting on him: his suggestions plus the plan's nine improvements,
the go-ahead for the look, and the Phase 4 slice 5 to 8 plans.

Done by Abhi on 5 Nov: APP_STAGE=development in both dev Vercel projects;
OPS_ALERT_EMAIL in fleetapp-web; dev database logins checked
(`admin_auth_role` had been made on Neon's screen and could bypass
row-level security: rebuilt by SQL, new password in Vercel, all four now
pass; runbook updated); VERCEL_TOKEN secret and VERCEL_ORG_ID,
VERCEL_WEB_PROJECT_ID, VERCEL_ADMIN_PROJECT_ID variables in GitHub, so
GitHub now puts both apps live after each database update. The review-fix
branch was merged into main on 5 Nov (fast-forward), with Renovate's four
updates applied on top (GitHub Actions pinned; prettier, typescript-eslint,
@types/node, @types/qrcode). GitHub's checks now run again: the dev database was updated (0042 to
0051) by GitHub at 17:30 UTC on 5 Nov. Putting the apps live from GitHub
failed: building outside Vercel can't read Vercel's secret settings, so the
deploy step now sends the checked commit to Vercel to build (migrate.yml). Checked at 18:10 UTC: Vercel now builds the commit and accepts every
setting except `APP_STAGE` for Production, the one step below. Done by Abhi on 6 Nov:
`APP_STAGE=development` now ticked for Production in both dev projects.
**Abhi:** `APP_STAGE=development` must also be ticked for **Production** in
both dev Vercel projects (the dev site is those projects' Production; the
earlier step said Preview and Development only, which was wrong). Until
then every new build of the dev site stops at the test-inbox safety check,
so the admin site stays on an old build using the deleted login password and
won't open. 6 Nov: the first full GitHub deploy worked (check, database,
both apps live; admin site confirmed by Abhi), so Vercel's own deploys from
main are now off (`git.deploymentEnabled` in both vercel.json): GitHub is
the only way code reaches the dev site. Branch previews still build.

Overnight 5 to 6 Nov: browser tests added for the Renter's details sent
from a phone and reviewed (send back, approve), the insurance policy page,
admin Suspend/Reactivate and the damage page. **Bug found and fixed:** a
new policy's ticked cars, "Add car" on a policy and "Put on an existing
policy" on a car were never saved (their field names were taken from
browser-only files, which the server can't read); a check now stops that
kind of mistake. Plans drafted for approval: docs/plans/phase-4-slice-5.md
(weekly debits) and docs/plans/phase-4-slice-6.md (failed payments and
arrears). Flagged, not changed: the admin Suspend button asks with the
browser's own pop-up, not the shared ConfirmButton (rule 29). Abhi: add batch 2's new Stripe event types to both event
destinations (list in docs/launch-checklist.md). Batch 5 done (5 Nov 2026). Batch 6 (database update safety) built
(docs/plans/review-fixes-batch-6.md); Abhi: add the Vercel token and project
IDs to GitHub so the apps go live after their database updates (done 5 Nov). Batch 7 (everything
left from the review, docs/plans/review-fixes-batch-7.md, approved 5 Nov):
all five slices built (handovers, swaps, cars and files, money and links,
screens and admin). Next: Phase 4 slice 5 (weekly debits). Abhi: the S3
`incoming/` clean-up rule (A7-6), one step at a time when we get there. Abhi: add the second Stripe event destination (connected
accounts) and its secret, then try slice 4 on the dev site. Then Phase 4
slice 5 (weekly debits).
Open idea: trim the phone rules to Australia only with libphonenumber's
metadata generator (about 40 KB off each form page); running the
generator needs Abhi's say-so.

## Open items

- **Slice 6 step 6c, the second try (plan approved 19 Dec; part 1 of 3
  on the dev site since 29 Dec).** docs/plans/phase-4-slice-6c.md,
  "What part 1 built" and "What the review found and changed". Decided
  by Abhi on 19 Dec: two unpaid in a row is counted per direct debit
  (all that Renter's rentals stop), and one email per Renter listing
  every car. Database update 0075 ran on the dev database on 29 Dec, so
  it is never edited again.
  Decided 29 Dec (Abhi: "do what you feel is best then merge"): a
  second try waits until the Renter's email about the failure has gone
  (built and reviewed 29 Dec, see the plan's "The second try waits for
  the Renter's email").
  **For Abhi to try (on the dev site now):** O-627 to O-636, and the changed
  rows O-557, O-559, O-571, O-579, O-591, O-606, O-608, O-609, O-612,
  O-613 and O-615. Stripe's test bank account for "the bank did not pay
  it" (the one a second try follows) is BSB 000000, account 222222227;
  rows O-591 and O-608 used to give 111111113, which is "account
  closed", and are corrected.
  Still to build: part 2 (two unpaid in a row) and part 3 (one email
  per Renter), each with its own review.

- **Slice 6 step 6b, part 2 (built 13 Dec, on the dev site since 14 Dec).**
  **For Abhi:** try O-617 to O-626 and the changed rows
  O-578, O-580, O-581, O-584 and O-585. Decide later (launch checklist): whether "Checked" needs an
  un-tick; whether failures that need checking but were not cut off by
  a disconnect belong on a list.

- **Slice 6 step 6b, part 1 (built 13 Dec, on the dev site since 14 Dec).**
  **For Abhi:** (1) Merged 14 Dec (database updates 0073 and 0074 have
  run on the dev database). (2) Done by Abhi on 19 Dec: `payment_intent.canceled` added to the
  dev Stripe destination "Fleet dev connected events" (now 15 events;
  same address and signing secret); to do again for live at launch
  (launch checklist).
  (3) Try O-608 to O-616 and the changed rows O-557 and O-591; the
  Renter's email goes at about 9:30am or 3:30pm Perth time. (4) Decide:
  one email per Renter covering all their cars, instead of one per
  rental (recommended, with step 6c). Choices made without asking, to
  tell him: weekend emails from 9am (the plan said 7:30am every day);
  "in the last 7 days" where the plan said "this week"; no Renter email
  when Business details has no phone or email; one Needs attention line,
  not two, when a failure ends the direct debit.

- **Slice 6 (approved 13 Dec; step 6a built 13 Dec).** The plan
  (docs/plans/phase-4-slice-6.md) and step 6a are on main (13 Dec).
  **For Abhi:** try O-556,
  O-557, O-566, O-568, O-586 and O-604 to O-607 in the test checklist on
  the dev site. Wording changed from the plan's examples, to tell Abhi:
  the usual bank refusal now reads "(for example not enough money, or
  the Renter stopped it)", and the two Stripe limits are worded apart.
  Both decisions were answered 13 Dec (yes to each): a late fee only
  where the Renter's bank was the reason and after the second try; a
  rental's automatic debits stop after two failures in a row. For the
  lawyer before launch: the consumer-lease question (L-01) and the
  late-fee wording. A mockup of the Owing page comes before step 6e is
  built.

- From money review B (11 Dec): B-01, B-02 and B-08 are fixed, merged
  into main and live on the dev site (see Done). **For Abhi:** try
  O-588, O-326, O-327 and O-328 in the test checklist. The plan for
  Overdue (B-03, B-05) is built and merged into main (12 Dec;
  docs/plans/overdue-and-direct-debits.md; no database update; see
  Done). **For Abhi:** try O-590 to O-593 and the changed rows O-471,
  O-475, O-485 and O-553. Still **for Abhi to
  decide:** whether a charge may be dated in the future (B-04;
  recommended no, and the hand-payment review gives one more reason).
  The hand-payment build (docs/plans/hand-payment-names-its-charge.md)
  is merged into main with the debit-run change (13 Dec; database
  update 0071 applied on dev). **For Abhi:** try O-595 to O-603 and the
  changed rows O-278, O-327, O-335, O-337, O-475, O-548 and O-594. The rest (B-06, B-10, B-11, what the fix left open, and the
  slice 7 notes B-07 and B-09) is on docs/launch-checklist.md under
  "Money review B".

- From money review A and its fixes (10 Dec): (1) The fixes for A-05,
  A-01, A-02 and leftover W5 are merged into main and live on the dev
  site (see Done). (2) **For Abhi:** try the new and changed rows in the
  test checklist on the dev site (O-343, O-362, O-557, O-563, O-571 and
  O-578 to O-583). (3) Before Package C, allow Stripe's and
  the regulators' websites in the cloud environment's network settings,
  or its law and Stripe facts will all read "unverified". (4) Package B
  (ledger, invoices, bonds) is done, see the next item; Package C (slice 6
  plan) of the review brief is done (13 Dec, see Done). (5) The fix for a bond payment under way when Stripe is disconnected
  is merged into main and live on the dev site (see Done). **For Abhi:**
  try O-580, O-362 and O-584 to O-587 in the test checklist; the bond
  rows need a Stripe test account disconnected while a bond is still
  clearing (steps given in chat, one at a time).

- Abhi's request (11 Nov, for later, needs a plan and his go): a new
  Operator's first sign-in should take them to an onboarding page where
  they fill in all their details (business details, then the rest of the
  setup) before using the app, instead of landing on the home page with a
  "Finish setting up" card. Found while making the "Debit Test" business
  for the Stripe sandbox test.

- Late-car review follow-up (8 Nov, low): if a car's status were ever wrong
  (out but marked Available), a swap or handover into it is refused by the
  possessions overlap rule as an error page rather than a message. Catch
  `possessions_no_overlap` as a clash in a later slice. Unreachable today.
- Browser test flake (7 Nov): the accessibility check can run before a
  page's tab name appears (seen once on Needs attention). Fix in the shared
  test helper by waiting for the title first.
- From the overdue slice's deep review (7 Nov, both checkers confirmed no
  bug): (1) only app code stops a reversal of a reversal; a database check
  would make it impossible (schema change: plan first). (2) A booking's
  "First rent" is dated at the planned start, so a late pickup shows a past
  date (amount right). (3) Whether a cancelled booking with an unpaid
  cancellation fee should show as Overdue: asked Abhi.

- Handover offline: the offline helper only keeps pages first opened under
  `/rentals/`. A handover page reached by tapping through from the Rentals
  list or Home is only kept for poor signal after one reload (found in look
  slice 2; the browser test reloads first). Needs its own small fix.
- Two buttons named "Search" on a phone's Renters list (the list's own and
  the top bar's); one may need a clearer spoken name.

- **Before launch: docs/launch-checklist.md** (relaxed admin sign-in, full
  security review, production settings, legal).
- Production buckets (before go-live): set the bucket clean-up rule for
  old copies to 7 days, not 30, so deleted files are gone ~30 days after
  deletion. See docs/legal-notes.md.
- Address lookup: Google Places (New), project `fleetapp-dev-513004` on
  the Altus Google account. Key `fleetapp-web-dev` (Places API (New)
  only) in Bitwarden and Vercel. Daily caps 300 each on
  AutocompletePlacesRequest and GetPlaceRequest; budget alert at $10.
  Before production: a production project with higher caps, and an
  in-app daily limit per Operator (needs a small table: plan first).
- Legal notes for the privacy policy and terms are kept in
  docs/legal-notes.md; every task now checks the legal side.
- Product name decided: PintoFleet (rule updated in CLAUDE.md). The logo
  is the PintoTech emblem plus a PINTOFLEET wordmark built from the
  PintoTech letters. A simpler emblem for small sizes (browser tab, phone
  header) would still help. Abhi to check the name is free
  (ASIC business names, IP Australia trade marks, domain).
- `AUTH_ISSUER_NAME` and `EMAIL_FROM` are set to PintoFleet in both
  Vercel projects. Authenticator entries made before then keep their old
  name until re-enrolled.
- Pricing model TBD.
- SMS provider TBD.
- Confirm Stripe DDR notice rules before building rate changes.
- Migrations do NOT block the Vercel deploy; every migration must be
  backwards compatible with the deployed code instead. Decided in
  slice 1.
- Login tables stay inside RLS, reached only by a dedicated database
  role. Decided before slice 2.
- "Remember this device": 14 days for Users (built in slice 4), off
  entirely for Admins (confirmed by Abhi, 30 Oct 2026: not adding it).
- `BETTER_AUTH_SECRET` encrypts every authenticator enrolment. Losing it
  means every Admin re-enrols. Belongs in Bitwarden as well as Vercel.
- When Renters arrive: admins can currently read every Operator's
  activity log, which is where Renter details will end up. Needs
  narrowing in the slice that adds Renter records.
- Cloud sessions reach Neon only if the Neon host is in the
  environment's Allowed domains, AND only through Node's built-in
  WebSocket with NODE_USE_ENV_PROXY=1 (the `ws` library ignores the
  session proxy). Done as a one-off for the first-Admin run. Any future
  script run against Neon from a session needs the same.
- `EMAIL_TRANSPORT=dev_outbox` must never be set in production: the test
  inbox holds working invite links. Production needs Postmark first.
- The admin app can't be run against a local Postgres (it uses Neon's
  driver), so new admin pages are checked by tests and a production
  build, then on the live dev site.
- `@types/node` is on the Node 26 line (26.6.x) but `.nvmrc` pins Node 24 and
  Vercel runs Node 24. The type hints could let code use something only Node
  26 has, which would fail when run. Recommended: pin `@types/node` to the 24
  line and tell Renovate to hold it there. Abhi to decide.
- Tests that fix a date (e.g. "8 Nov") and then compare with the real clock
  stop working as time passes. The two found on 10 Dec are fixed; if checks go
  red on a branch with no related change, look for this first. 23 test files
  use fixed 2026 dates; most hand the clock in and are safe, only those that
  meet the database's real clock can break. Not audited yet.

- A "forgot password" request for a real address takes a little longer to
  answer than one for an unknown address (the email is sent before
  replying), which in theory hints which addresses have logins. Fix when
  Postmark goes in: send in the background with Vercel's waitUntil.
- Admin password reset (deferred from slice 2) still not built: an Admin
  who forgets their password needs the first-Admin approach or a direct
  database fix. Worth its own small change.
- When a "change my password" setting is built for Users (or Admins), it
  must forget remembered devices too, as password reset now does
  (`forgetRememberedDevices` in apps/web/src/lib/password-reset.ts).
- Admin redeploy after the `EMAIL_TRANSPORT` typo: later pushes deploy
  admin again, so this resolves itself; check `fleetapp-admin` shows a
  recent deployment as Ready.
