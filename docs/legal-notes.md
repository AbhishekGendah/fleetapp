# Legal notes

A running list of everything with a legal side: what the privacy
policy, the terms and the Operator agreement will need to say, and
what needs a lawyer's view. Added to as each feature is built. These
are notes, not legal advice: have a lawyer review before the first
real Operator goes live.

Each entry gives: what happens, why it matters, and what to do.

## Who is responsible for what (decide with a lawyer)

- Operators collect Renters' personal information, and PintoFleet holds
  it on their behalf. The Operator agreement needs to say who is
  responsible for what under the Privacy Act 1988 (Australian Privacy
  Principles, "APPs"): usually the Operator for why they collect it, and
  AGS for keeping it safe.
- The Privacy Act's small business exemption (turnover under $3M) may
  not apply to AGS or Operators: it does not cover businesses that hold
  personal information for others or trade in it. Get a view on this
  before assuming either is exempt.
- Notifiable Data Breaches scheme: if Renter data leaks, affected
  people and the OAIC may have to be told. The Operator agreement should
  say who tells whom, and how fast.

## Sending data overseas (APP 8)

Each of these services may process personal information outside
Australia, or is run by an overseas company even when the data is
stored in Sydney. The privacy policy needs to name them (or the kinds
of service) and the countries.

| Service                                   | What it sees                                                                                                                       | Where                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Google Places (address lookup)            | Address text as it is typed; nothing else                                                                                          | Google, worldwide              |
| Have I Been Pwned (leaked-password check) | 5 characters of a scrambled fingerprint of a new password; not personal information, and the password cannot be worked out from it | Run from Cloudflare, worldwide |
| Postmark (email, live)                    | Names, email addresses, email contents (signed PDFs, reports with photos, invoices)                                                 | USA                            |
| Stripe (payments, live)                   | Renter names and emails, bank and card details (typed into Stripe), payment history                                                | Stripe, Australia and USA      |
| Vercel (hosting)                          | Everything passing through the app; functions run in Sydney                                                                        | US company                     |
| Neon (database)                           | Everything stored; data in Sydney                                                                                                  | US company                     |
| AWS S3 (files, live)                      | Photos, documents and licence scans; stored in Sydney                                                                              | US company                     |
| SMS provider (TBD)                        | Renter phone numbers and message text                                                                                              | TBD                            |

## Address lookup (Google Places)

- **What happens:** as someone types an address, the typed text goes to
  Google to get suggestions. It goes from our server, so Google does not
  see the person's IP address or browser. No name or phone number is
  sent with it.
- **Privacy policy:** one line saying addresses are looked up with
  Google and may be processed overseas.
- **Google's terms:** suggestions shown without a Google map must show
  the Google logo. Google forbids storing its content except place IDs,
  but its policy page has a carve-out for a street address the person
  could have typed themselves without the lookup. Our app saves only
  the address the person chose, as their own entry.
  **To confirm:** read the full carve-out on Google's Places policy page
  (developers.google.com/maps/documentation/places/web-service/policies)
  before go-live. That site was not reachable from the build environment.
- **Logo, to do before go-live:** the suggestion list says "Powered by
  Google" in text for now. Google's terms ask for its logo image; swap it
  in from Google's official logo files (download from Google's Maps
  Platform attribution page).
- **Never logged:** what was typed, or the error text Google sends back
  (it can quote the address). Only the kind of failure is logged.

## Logins and devices (already built)

- Two cookies are needed to sign in: the session, and "remember this
  device" (14 days, only if ticked). A third, long-lived cookie
  recognises a browser so the User can be emailed when a new device
  signs in. The privacy policy should list them. They are essential, so
  Australia has no cookie consent law today, so no banner is expected (confirm with the lawyer).
- The "add to home screen" guide remembers that it was dismissed in the
  browser's own storage on that phone (no personal information, never
  sent to us). Essential-style preference; list it with the cookies.
- Sign-ins, failed sign-ins and lockouts are recorded in the activity
  log with the time and the kind of device. The privacy policy should
  say what is logged and for how long.

## Stored files (logo, car photos, documents and attachments built)

- Files are stored with Amazon S3 in Sydney (an American company; already
  in the overseas table). Both buckets are private; files are only ever
  shown through links that expire in minutes, issued after checking who
  is asking.
- No original file names are kept, because they often contain people's
  names.
- Images are redrawn on the device before upload, which also removes the
  hidden details phones add to photos, such as the GPS location where a
  photo was taken. Worth saying in the privacy policy.
- Deleted files are kept 30 days, then removed for good (rule 23). A car's
  photos and documents can be brought back by the business in that time
  (batch 7).
- **Receipts and tax papers** attached to a car's costs, purchase, sale,
  rego or insurance are kept 5 years after they are removed, hidden but
  recoverable, then deleted (batch 7 decision 4): the ATO wants records
  behind GST claimed kept 5 years. Purchase and sale papers show the other
  person's licence and date of birth, so they are kept that long too; the
  privacy policy should say so. Lawyer to confirm 5 years is the right
  period, and from when (removal, or the tax year's end).
- **Damage photos** backing a charge to the Renter or an open insurance
  claim can't be removed until it is settled (batch 7 decision 3): they are
  the evidence if the Renter disputes the charge.
- **Old checklist photos** move to S3 Glacier Instant Retrieval a year after
  their rental came back (rule 23). Same Sydney region, same protections,
  opened as quickly; nothing changes for the privacy policy.
- **Car photos** can show people, number plates of other cars, or a home
  in the background. They are the Operator's records; the privacy policy
  should say photos of cars are kept to record their condition. Operators
  should avoid photographing people.
- **The in-app camera** asks the phone for permission once and only runs
  while it is open; nothing is recorded but the photos taken. Photo names
  use only the rego, date and a number.
- **Car documents** are named by the Operator; the name is kept, the
  file's own name is not. A document showing someone's licence or identity
  (e.g. a transfer form) belongs on the purchase or sale, not here; the
  Documents tab says so.
- **The in-app photo viewer** shows a photo or image paper only when it is
  opened, through the same short-lived link; opening a purchase or sale
  paper there is logged each time, as before.
- **Attachments** on rego, insurance and costs go in the ordinary storage.
  Papers attached to a purchase or sale go in the separate identity
  storage (rule 8), as they usually show the other person's licence and
  date of birth. Every opening of one is written to the car's Log with who
  opened it. Admins cannot open any of them. Attachment names use only the
  rego, what the record is and a number, never the other person's name.
- **Before go-live:** each bucket's own clean-up rule keeps an old copy
  for another 30 days after the app removes a file, so a file can last
  about 60 days in all. Fine for dev (no personal data). The production
  buckets must use 7 days, so "removed after 30 days" stays true for
  Renter photos and licence scans (APP 11.2, deletion requests, breach
  exposure).

## Exports (built for the admin Operator list)

- A CSV or Excel export copies data onto someone's own computer, where we
  no longer control it. Exports are never cached by browsers or proxies,
  and cells that look like formulas are made plain text so a file cannot
  run anything when opened.
- **Renters list export (built):** each download is recorded in the
  Operator's activity log (who, when, CSV or Excel, how many rows). It holds
  name, phone, email and status only. The privacy policy and the Operator
  terms should still say Operators are responsible for what they export.

## Cars (Phase 2 step 1, built)

- A car's rego, VIN and details are not personal information on their own.
  They can become so once linked to a Renter (who had which car when), which
  arrives with rentals in Phase 3: treat car history as personal from then.
- The built-in make and model list uses manufacturers' names only to
  describe the cars, which trade mark law allows. No logos are used, and no
  paid or copied database: the list was compiled from public information.
- Car exports (CSV/Excel) hold no personal information today. When rentals
  add Renter names to car lists, the export rules under "Exports" apply.

## Car models list (built)

- AGS keeps one shared list of car makes and models; every Operator's car
  form suggests from it. Names of cars only, no personal information.
- **AGS can correct an Operator's car's make and model** from the admin
  site ("Typed by Operators"). This is the one place AGS changes an
  Operator's records. The change is limited to make and model, shows in
  the car's History as made by AGS, and is in AGS's own admin log. **The
  Operator terms should say AGS may correct car make and model names to
  keep the shared list consistent.**
- To do this, the admin site sees, for cars not in the list: the Operator's
  business name, the make and model typed, and when the car was added.
  Nothing else about the car, and nothing about Renters.

## Rego and insurance (Phase 2 step 2a, built)

- Rego renewals and insurance policies are business records, not personal
  information. Policy numbers and costs stay inside the Operator's account;
  the admin app cannot see them.
- **Record keeping:** rego and insurance costs (with their GST) are tax
  records. Removing a renewal or archiving a policy only hides it; the
  record stays, so the Operator can still produce it.
- **GST:** the app records the GST shown on each bill: a tenth prefilled for
  insurance premiums (changeable), copied from the notice for rego (only
  its injury-insurance part carries GST), and none at all for an Operator
  not registered for GST in Settings. It does not decide whether the Operator can claim it; that
  is between the Operator and their accountant. Worth a line in the terms.
- **Insurance excess** is recorded now and will be used to cap damage
  recovery charged to Renters (Phase 3/4). Charging a Renter more than the
  contract allows is a consumer-law risk; check when that is built.

## Purchase, sale and costs (Phase 2 step 2b, built)

- **Sellers' and buyers' details are personal information** (the Privacy
  Act applies even though they are not Renters): name, phone, address and
  the buyer's licence number. Collected to prove when ownership changed and
  to pass on a fine that arrives after a sale. The privacy policy and the
  Operator terms should say so.
- They stay inside the Operator's account. The admin app has no access to
  the tables, and the history (which AGS staff can read) records only that
  a detail changed, never the detail itself. Licence numbers are never
  logged (rule 7).
- **Transfer of ownership:** the sale screen reminds the Operator that fines
  can still reach them until the transfer is lodged. The rules (who lodges,
  by when, stamp duty) differ by state; check each when fines are built
  (Phase 6).
- **Record keeping:** purchase and sale details and costs are tax records
  (5 years). Removing a cost or cancelling a sale only hides it; the record
  stays.
- **Transfer papers and receipts** attach to the purchase or sale and go in
  the private identity storage (rule 8). They are tax records too: removing
  one hides it and keeps it 30 days, so keep a copy elsewhere if it is the
  only one. Decide with the accountant whether removal should be blocked
  for 5 years instead.

## Renters (Phase 2 step 3 built)

- **Renters' personal information is now collected:** name, preferred name,
  phone, email, date of birth, home and postal address, and an emergency
  contact (a third person's details: the privacy policy should say they are
  kept only to reach someone in an emergency). Before the first real
  Operator, the privacy policy, the Renter privacy notice and the Operator
  terms need the lawyer.
- **The admin app has no access to Renters at all** (no database grant), and
  a test proves it. Renters are never shared between Operators.
- **The Log never holds Renter details**, only which one changed. Status
  changes show Active / Do not rent, but not the reason.
- **Do not rent reasons** can be asked for by the Renter (APP 12), and one
  about a crime or health would be "sensitive information". The screen
  says: private to your business, facts only, the Renter can ask to see it.
- **Same phone or email** is only a note, not a block, so families can share.
- **Licences (part 2):** number, where issued (state or country), class, type
  and expiry. The licence number is never in the Log or the list export
  (rule 7). One Renter per licence, archived ones included.
- **Licence scans** are identity documents (rule 8): kept in the private
  identity storage, never shown as previews, opened only by pressing Open
  (was View, 7 Nov 2026) through a 5-minute link, and every opening is
  written to the Renter's Log with who looked. A replaced or removed scan is kept 30 days, then deleted.
  Licence scans are deleted on a timer (built, step 5, APP 11.2): to the bin
  12 months (an Operator setting, 1 to 60) after the later of being added and
  the Renter's last rental, never while a rental, fine or dispute is open,
  then gone 30 days later. The licence details themselves are kept (fines,
  tax records). The privacy policy template states this.
- **Notes (part 3)** are personal information about the Renter: the screen
  says facts only and that the Renter can ask to see them. A note is never
  edited; one removed by mistake is kept (in the download, marked removed).
  The Log never holds what a note says.
- **Access requests (APP 12):** "Download everything we hold" gives the
  Operator one Excel file with the Renter's details, licence (number
  included), status and reason, notes, when each scan was added and
  removed, and the full Log. The scans themselves are opened from the page
  if the Renter wants copies. Each download is logged. The Operator terms
  should say the Operator answers access requests within 30 days (APP 12
  requires a reasonable time) and checks who is asking before handing it
  over.
- **Overseas licences:** the form says visitors can drive on one only for a
  limited time and it must be in English or come with an International
  Driving Permit. The exact limits differ by state (e.g. three months after
  becoming a resident in most): check each before go-live, and whether the
  app should ask when the Renter arrived in Australia.

## Renter links (Phase 2 step 4, parts 1 and 2 built)

- **Sending a link:** the Renter's email address goes to the email provider
  (the test inbox in dev; Postmark, USA, in production: already in the
  overseas table). Emails come from the Operator's business name and replies
  go to the Operator's email, so the Renter knows who is contacting them.
  They are transactional (no marketing), so the Spam Act's unsubscribe rule
  does not apply, but they say who sent them and why.
- **Security (rule 26):** only fingerprints of links, codes and remembered
  phones are kept; links expire (7 days unless changed), can be cancelled,
  and a new link replaces the old one; a 6-digit code is needed on a new
  phone (10 minutes each; 10 wrong codes over the link's life lock it; at
  most 3 codes an hour; the code is never in the email's subject or preview).
  A link also stops once its details are approved, the Renter is archived,
  their email changes, or the Operator is suspended.
  Before the code the page shows only the business name and a masked email.
  Link pages send no referrer, are never cached and are not indexed.
- **Logged:** every link sent, cancelled, code emailed, phone confirmed and
  lock, as done by the Renter's link or the User. Never the address or code.
- **Privacy notice on the form (APP 5), built; wording to check with the
  lawyer before real Renters get links.** It names the Operator as the one
  collecting and says: why (renting, tolls, fines, damage, contact), that
  without the details the Operator may not be able to rent; who sees them
  (the Operator, PintoFleet as its system, government agencies for fines and
  tolls); the overseas services (email in the USA, Google for the address
  search); and that the Operator's privacy policy says how to access or
  correct them and complain. Each Operator needs a privacy policy for this to
  point to: AGS supplies a template (decided 31 Oct 2026), drafted from the
  OAIC's APP 1 guidance at docs/legal/renter-privacy-policy-template.md, for
  one lawyer review before launch. The Operator terms should say the template
  is a starting point and each Operator is responsible for it fitting their
  business. Keep the template in step with what the app collects: update it
  in the same task whenever a new kind of Renter data or overseas service is
  added.
- **What the Renter sends is held, not applied:** it waits for the
  Operator's review (part 3) and the record does not change until approved.
  Licence photos go to the identity storage as for scans, are never shown
  back on the link, and a new photo for a side sends the last one to the
  30-day bin. Sending is logged as done by the Renter's link; what was sent
  is never written into the log.
- **The Operator's review (part 3, built):** approving copies the details in
  and the photos become the licence scans; each change is logged as made by
  the User who approved, after the Renter's link sent it. Sending back emails
  the Operator's note to the Renter (transactional, from the Operator's name)
  and shows it on the link; the note is never written into the log. Photos
  are opened only behind View, every look logged.
- **Retention of what was sent (built, step 5):** everything a Renter sent
  through a link, approved included, is removed 30 days after the link ended
  (photos to the bin, gone 30 days later). Approved details are on the record
  by then; the Log keeps that they were sent and who approved them.
- **APP 12 (built):** "Download everything we hold" has a "Sent through link"
  sheet with what is still held.
- **The form is kept on the Renter's own phone (browser storage) while they
  type** (changed after the code review): only boxes they change, never the
  licence number; old kept forms are swept on every visit and forgotten once
  sent. On a shared computer someone after them could still see unsent
  changes (address, date of birth) until the link ends. Acceptable for now
  (their own data, on a device they chose).
- **Address search on the link** is limited to 50 per link so a link cannot
  run up the Google bill; Google sees the address text typed (already in the
  overseas table).

## Bookings (Phase 3 slice 1, built)

- **Personal information:** a rental links a Renter to a car and dates
  (where and when someone has a car). It stays inside the Operator's own
  records: row-level security keeps it to that Operator, and the admin app
  has no access to rentals, rates or car holds (tested). Nothing new is
  sent overseas: calendar and date pickers run in the browser.
- **Log:** the rental's notes and a cancellation reason may hold personal
  details, so the Log records only that they were set, never what they say
  (the same rule as Renter notes). The warnings a booking went ahead with
  (e.g. "licence expires during the rental") are logged as codes.
- **Settings copied onto each rental (rule 14):** the terms a rental was
  made under can be shown later, which helps if a Renter disputes them
  (consumer law: the Operator must apply the terms agreed at the time).
- **Minimum age and provisional licences:** set by each Operator, to match
  their insurance. The Age Discrimination Act 2004 has an exemption for
  terms based on insurance or actuarial data, which is how car hire age
  limits are usually justified; the lawyer should confirm it covers an
  Operator's own limit. The Operator terms should say the Operator sets and
  is responsible for these rules. Added to the launch checklist.
- **Do not rent:** a Renter marked Do not rent cannot be booked. The reason
  stays the Operator's private note (already covered under Renters).

## Contract templates and issued documents (Phase 3 slice 2, built)

- **No legal wording from AGS:** the starter template gives layout,
  headings and "write your terms here" notes only, with a note at the top
  to have the finished contract checked by a lawyer. The Operator writes
  and owns their terms (unfair contract terms law applies to standard-form
  contracts, with penalties). The Operator terms should say so; already on
  the lawyer list.
- **Record keeping (rule 12):** every saved template version is kept
  unchanged; issued documents (the PDF and its SHA-256 fingerprint) can
  never be changed or removed, nor their PDF file binned, by anyone,
  including the database's top login (tested). Contracts are commonly kept
  7 years; decide the retention period with the lawyer before any deletion
  rule touches them.
- **Personal information in PDFs:** a filled-in contract holds the
  Renter's name, date of birth, address, phone, email and licence number.
  Previews are made on request, never stored, and sent with "no-store" so
  no browser or proxy keeps a copy. Stored (issued) PDFs come with signing
  in slice 3, in general storage (a contract is not an identity document)
  and opened only through 5-minute links.
- **Overseas:** PDFs are made on our own servers (Vercel, Sydney) with an
  open-source library; nothing is sent to another service.

## Handover on the Operator's phone (Phase 3 slice 5, built)

- **The Renter's acceptance (Electronic Transactions Act):** the Renter
  signs with their finger on the Operator's phone, in person. The app
  records who was signed in (the Operator's User), when, the exact words
  accepted and the signature, inside the fixed report. Identity rests on
  the Operator checking the Renter against their licence at the car: the
  Operator terms and training notes should say so (add to the lawyer list
  with the signing record question).
- **Possession (fines, tolls):** possession starts at the moment of
  acceptance and is recorded against the car with no overlaps allowed.
  This is the record fines are matched to in Phase 6, so the time must be
  right: it is the server's clock at acceptance, never typed.
- **Photos (APP 3, 11):** handover photos show the car, but can catch
  people, other number plates or the inside of the car (belongings).
  They are kept with the rental like other car photos, in general
  storage, and can no longer be removed once the handover is finished
  (they are evidence). The retention period for car photos is still to
  be set with the lawyer (already on the list); rule 23's move to cheaper
  storage after a year applies.
- **Kept on the phone (APP 11, security):** while a handover is under way
  the phone keeps what was typed, the photos waiting to send and the
  checklist page (the Renter's name, the car, the kilometres). Only the
  handover page is kept, never other pages. It is wiped once the Renter
  accepts on that phone, and anything older than 7 days is wiped
  automatically. A lost phone still holds up to a week of handovers: the
  Operator terms should ask Operators to lock their phones (screen lock).
- **Bond short at handover:** the Operator can hand the car over with the
  bond not yet paid only by giving a reason; the reason is kept with the
  handover and the Log records that it happened.
- **Emails:** the report goes to the Renter and to the business email, as
  for signed contracts (transactional; Postmark when set up).

- **No GST on a bond:** it is security, not payment for a supply, so no
  GST is recorded on it. When part of a bond is kept to cover a charge
  (damage, unpaid rent; Phase 4), GST follows that charge's own type, not
  the bond. Confirm with the accountant before Phase 4 (on the list).
- **Not a residential bond:** the state bond-lodgement schemes (e.g. WA's
  Bond Administrator) cover tenancies, not vehicle rentals, so the
  Operator holds the bond themselves. The Operator's contract must say
  when the bond is paid, what it can be used for and when it is returned
  (the starter template has a note for this). Australian Consumer Law:
  keeping a bond without a basis in the contract can be challenged.
- **Record keeping:** bond entries are never changed or deleted; mistakes
  are corrected by a cancelling entry with the reason, so the history is
  complete for disputes and the tax records (5 years).
- **Personal information:** a bank transfer reference can hold a name, so
  references and correction reasons stay with the bond and never go into
  the activity log (rule 7). The admin app cannot read bond entries.

- **Electronic Transactions Act 1999 (Cth) s 10, and each state's own Act (e.g. WA 2011):** the
  signer is identified (a code emailed to them, typed on their phone), the
  method shows their intention (they sign the exact text they read; its
  fingerprint is checked and recorded), it is reliable (each step is
  recorded with time, internet address and browser) and they consent to
  signing electronically (a separate tick, with the exact words kept).
  Some documents can't be signed electronically in some states (e.g.
  deeds, statutory declarations): a rental contract is fine, but fines
  nominations (Phase 6) must be checked. Add to the lawyer list: confirm
  the signing record page is enough for each state.
- **What is stored (APP 3, 11):** for each signing step, the time, the
  internet address and the browser description; for the signature, the
  method, the typed name or the drawn image (inside the PDF), and the
  consent words. Kept as signing evidence, never in the activity log or
  error logs (rule 7). Append-only: no one can change or delete it,
  including AGS. The admin app cannot read it.
- **Privacy notice:** the Operator's privacy policy should say that
  signing records the internet address and device used, and why (proof
  of who signed). Add to the Operator terms / privacy template list.
- **Emailed copies:** the signed PDF (with the Renter's details) is
  emailed to the Renter and to the business email in Settings. Emails
  pass through Postmark (US) once it is set up: already disclosed as
  overseas sending for codes and links; the attachment adds the contract
  itself, so the disclosure should name "documents you sign" too.
- **Record keeping:** the signed PDF and its fingerprint are kept for good
  like every issued document (retention period still to be set with the
  lawyer, see Contract templates above). Spam Act: these are transactional
  emails (no marketing, no unsubscribe needed).
- **Changes after sending (rule 14):** if the rental's details or the
  template change after the link was sent, signing is refused and a new
  link must be sent, so a Renter never signs text other than what they
  were sent.

- The admin login reads only who did what and when in Operators' history,
  never the values (database column grants, migration 0025), so Renter or
  car details can never reach AGS staff that way, whatever a future change
  writes into the history (rule 5, APP 6 and 11).
- Production refuses to start with the test inbox, which holds working
  Renter links and codes; the test inbox exists in dev only (fake data).

## Return (Phase 3 slice 6a, built)

- **Possession end (fines, tolls):** possession ends at the return time
  the business records, which can be entered later for an after-hours
  drop-off. It can never be before the handover or in the future, and the
  Log shows who entered it and when, so the record of who had the car is
  defensible if a fine is disputed.
- **The Renter's signature at return is optional** (design 05): when they
  are not there, the report says so in plain words and that the business
  recorded the return. Operators who want the Renter's signature every
  time can switch on "Must the Renter sign when the car comes back?". Add
  to the lawyer list with the handover acceptance: whether an unsigned
  return report is enough evidence of the car's condition for a damage
  claim against the Renter (consumer law: unfair terms if the contract
  makes the Renter liable for damage they never saw recorded).
- **Return report:** fixed with its fingerprint (rule 12) and emailed to
  the Renter and the business, as the handover report. Photos at handover
  and return sit side by side; new damage is listed separately.
- **Bond:** the card shows how long the bond is kept after the return
  (the rental's own setting). Refunds or deductions are Phase 4; any
  deduction for damage will need the Renter told why (consumer law).

## Damage records and insurance claims (Phase 3 slice 6b, built)

- **Who had the car is a suggestion, never a charge:** for damage found
  away from a return, the app suggests the Renter who had the car that day
  from possession (rule 15) and the Operator confirms or clears it. Nothing
  is charged or sent to the Renter here; recovering a repair or the excess
  is Phase 4, where the Renter must be told what they are charged for and
  why (consumer law: no charge for damage they did not cause, and a fair
  chance to dispute it).
- **Personal data:** a damage record links to a Renter, so it is part of
  "Download everything we hold" for them once that covers damage (see
  "Coming with later features"). Claim numbers and insurer notes are business records, not
  identity documents. Admin cannot read them (rule 5).
- **Record keeping:** records are archived, never deleted; one from a
  return cannot be removed at all, only marked Not repairing, so the
  history behind a later claim stays complete.

## Changes of terms (Phase 3 slice 7a, built)

- **A rate rise needs the Renter's agreement:** a new weekly rate is sent
  as a change-of-terms form and counts only once the Renter signs it.
  Consumer law: a term letting the business change the price on its own
  is likely unfair (Australian Consumer Law, unfair contract terms). Ask
  the lawyer whether an end-date change also needs the Renter's signature
  in every case; for now it takes effect at once (agreed with the Renter)
  and can be sent to sign.
- **Direct debit:** before Phase 4 charges from a new rate, confirm
  Stripe's notice rule for a changed direct debit amount (decision 5).
  The earliest a rate can start today is tomorrow.
- **Short notice:** ending an ongoing rental with less notice than the
  rental's terms is allowed (the parties may agree it) and logged.
- **Signing wording:** the Renter agrees to sign "this contract"
  electronically on the change-of-terms form too; check with the lawyer
  that this wording suits a change of terms (add to the lawyer list).
- **Record keeping:** each change is kept for good with its reason, who
  made it and the signed form (rule 12 for the PDF).

## The ledger and charges (Phase 4 slice 1, built)

- **GST per charge type:** every built-in type starts as including GST;
  the business sets each in Settings → Charges. **Ask the accountant**
  which are taxable for a vehicle rental business: damage recovery and the
  insurance excess passed on (often treated as compensation, not a supply),
  tolls passed on at cost, and late fees. Until then an Operator can set
  any of them to GST-free or not subject to GST, and each line keeps the
  GST it was added with.
- **Rent from the handover, in advance:** the Renter pays for days they
  have the car, from the handover, not the planned start. An early return
  credits the unused days (when part weeks are charged by the day; the
  rental's own setting, agreed in the contract).
- **Charging for damage:** the charge says what it is for, and is added
  only once the rental is confirmed as the one that had the car. The
  screen reminds the Operator to charge only what the contract allows
  (Australian Consumer Law: unfair terms; the Renter must be able to see
  and dispute it).
- **Record keeping:** the ledger is a tax record: kept for good (at least
  5 years under the ATO's rules), never changed, corrections as
  reversals. The retention jobs never touch it.
- **Privacy:** payment references are the Operator's own; no bank or card
  details are stored (rule 7). Admin cannot read the ledger (rule 5).

## Invoices, credit notes, receipts and statements (Phase 4 slice 2, built)

- **Tax invoices (GST Act, ATO):** while the business is GST-registered
  on the issue date, an invoice is titled "Tax invoice" and shows the
  business's name and ABN, the date, each item with its price, how far
  each is taxable (GST in it, GST-free or no GST), the GST total, and the
  Renter's name (the ATO asks for the buyer's identity from $1,000; it is
  always shown). Otherwise it is an "Invoice" with no GST shown.
  **Ask the accountant:** whether issuing each week's invoice in advance
  on the charge day is the right tax point; (since 12 Nov 2026 a one-off
  charge is never held for the next weekly invoice: it has its own at
  once); and that the address and contact
  lines are enough (they come from Settings → Business details).
- **Adjustment notes:** a correction (a reversed charge, unused days
  credited) is issued as an "Adjustment note" while registered (GST Act
  s29-75), naming the invoice it corrects; otherwise a "Credit note".
  The ATO's Adjustment Note Information Requirements Determination 2022
  lists what one must hold. **Ask the accountant** to check ours against
  it (the business, the Renter, the date, the invoice corrected, each
  item and the GST taken off).
- **Numbers:** in sequence per business with no gaps (rule 17):
  invoices and credit notes share one run; receipts have their own. The
  database refuses a gap or a repeat.
- **Fixed once issued (rule 12):** each document's PDF is kept with its
  SHA-256 fingerprint, never changed; a prefix change never renumbers one.
- **Record keeping:** invoices, adjustment notes, receipts and statements
  are tax records: kept at least 5 years (ATO). The retention jobs never
  touch them.
- **Email:** each document goes to the Renter from the business (replies
  go to the business), as a transactional message about their rental, not
  marketing (Spam Act: no unsubscribe needed; it names the sender). An
  Operator can turn automatic emails off in Settings → Invoices.
- **How to pay:** the business may print its own payment details (e.g. its
  bank account for transfers) under its invoices. These are the
  Operator's own details, typed by them, not a Renter's (CLAUDE.md rule 7
  clarified 3 Nov 2026). A wrong number would go out on every invoice: the
  box says to check it.
- **Privacy:** the Renter's name and their car's rego are on each
  document, as on their contract. No bank or card details of the Renter
  are stored. Admin cannot read any of it (rule 5).

## Stripe accounts (Phase 4 slice 3, built)

- **Each business is the merchant** on its own Stripe account (full
  dashboard): it accepts Stripe's Services Agreement and Connected Account
  Agreement on Stripe's own pages, gives its details to Stripe there, pays
  Stripe's fees and handles its own refunds and disputes. AGS takes no
  cut. **AGS must accept Stripe Connect's platform terms** when turning
  Connect on, and the AGS terms with Operators should say payments are
  between the business, Stripe and the Renter.
- **What goes to Stripe from us:** only the business's name and email, to
  start its account. Its other details (ABN, bank account, the owners' ID)
  are typed into Stripe's pages, never ours. Stripe holds data in
  Australia and overseas (US): the privacy policy says so (APP 8).
- **What we keep:** the Stripe account's ID and three status values, and
  each Stripe event's ID and type (to handle it once). No bank, card or ID
  details (rule 7). Admin cannot read any of it (rule 5).
- **BECS limits:** new Stripe accounts start with low direct-debit
  limits; the page tells the business to ask Stripe for higher ones.

## Renter direct debit and bond (Phase 4 slice 4, built)

- **The Renter gives their bank or card details on Stripe's own page**, on
  the business's Stripe account. We store only Stripe's IDs and the method
  type (rule 7). The Renter's name and email go to Stripe to make them a
  customer of the business. Stripe holds data in Australia and overseas
  (US): the payments page says so, and the privacy policy must (APP 8).
- **The Direct Debit Request and service agreement are Stripe's**, shown
  and accepted on Stripe's page in the business's name. The Renter's
  acceptance is recorded by Stripe (the mandate); we keep its ID. A Renter
  can dispute a BECS debit with their bank for up to 7 years: the
  business's best evidence is Stripe's mandate, made by the Renter on
  their own device.
- **"Set up on the spot"** shows the Renter's link as a QR code on the
  Operator's phone; the Renter still types the emailed code and their own
  details on their own phone (or on the Operator's, while the Operator
  watches). The Operator never types a Renter's bank details.
- **Question for Stripe (Abhi to ask):** can a business enter a Renter's
  BECS details from a signed paper Direct Debit Request, and what must that
  form say and how long must it be kept? Until Stripe answers yes, the app
  offers only the Renter-typed way (rule 7 also forbids us holding them).
- **Bond by bank debit** takes up to 3 business days to clear; it counts
  only once Stripe says it succeeded (decision 2). A bounced one is shown
  and can be paid again. Refunds of a card bond come with closing a rental
  (slice 7).
- **Record keeping:** payments are tax-related records, kept with the
  ledger (never deleted by retention jobs). Admin cannot read any of it
  (rule 5).

## Rent in 24-hour blocks (review fixes batch 1, 4 Nov 2026, built)

- **Price terms the Renter agrees to:** rent is counted in 24-hour blocks from
  the signed handover, with a grace period (default 60 minutes) before another
  day is charged. A long-term rental (booked for the minimum, default 7 days,
  or ongoing) that ends sooner is re-priced at the daily rate unless the
  business waives it. Consumer law: a price rule the Renter has not agreed to
  is not enforceable and could be unfair, so these must be stated in the
  contract they sign. Built: merge fields for the daily rate, long-term
  weekly price, minimum and grace period, and wording in the default
  contract. A business's own contract that leaves any of them out shows a
  warning on its template page, as Renters on it have not agreed to them.
  Older templates still print the weekly rate and charge day correctly.
- **Rate changes** start at a rent week's start and can't be signed after it
  has begun, so a signed form always matches what is charged (no backdating).
  Phase 4 decision 3 (30 days' notice of a new debit amount for direct-debit
  Renters) is still to confirm with Stripe before slice 5.
- **Record keeping and GST:** every correction to rent already invoiced gets
  its own tax invoice or adjustment note. An adjustment note follows the tax
  status of the invoice it corrects, names what it takes back and prints
  reductions as minus amounts. Taking back a credit gets a tax invoice.
- **The daily-rate waiver's reason** is the business's own note: kept on the
  rental, shown to the business only, never printed for the Renter, and
  logged only as "waived" (it may say something personal).
- **AGS alert email** (`OPS_ALERT_EMAIL`) carries counts and business IDs only,
  never Renter details (rule 7).

## Fleet timeline (3 Nov 2026)

- **No new data or third party:** it shows the rentals already on the
  Rentals and Calendar pages (Renter's name, car, dates). DayPilot Lite
  runs wholly in the browser and sends nothing anywhere. Its licence
  (Apache-2.0) is listed in the third-party licences file with each build.

## Car swaps (Phase 3 slice 7b, built)

- **The Renter's acceptance:** the Renter signs the swap form on the
  Operator's phone, after reading that they hand back one car and accept
  the other in the condition shown in each checklist. The rest of the
  rental stays the same. The moment they sign is when possession moves
  (rule 15), so a fine is matched to the right car. Ask the lawyer whether
  this on-phone signature with that wording is enough (add to the lawyer
  list), as it is for the handover.
- **Copies:** the swap form and both reports are emailed to the Renter,
  as for the handover and return. They are transactional emails, so the
  Spam Act's unsubscribe rule does not apply.
- **Record keeping:** finished swaps can never be changed or deleted;
  each keeps its reason, who started it and the three documents (rule 12).
- **Privacy:** no new personal information is collected. Admin cannot
  read swaps (rule 5).

## Demo data (test site only, 2 Nov 2026)

- Every demo record is made up: names, emails at example.test (a domain
  reserved for testing, so nothing can reach a real person), phone numbers
  from the range the Australian regulator keeps for fiction, regos starting
  DEMO, licence numbers starting 41, sellers and insurers with made-up
  names. Licence "scans" and photos are drawings marked DEMO. Nothing is
  sent outside the test inbox, so the Spam Act and privacy rules are not
  engaged. Demo contracts carry a notice that nobody really signed them.
- The tool is refused on the live site (see docs/launch-checklist.md), so
  demo records can never sit beside real Renters' data.

## Business details (already built)

- An Operator's ABN, address, phone and email are business information,
  not personal information, unless the Operator is a sole trader. Then
  they are personal and the APPs apply. Treat them with the same care.
- Legal name, ABN, address, phone and email are required. A tax invoice
  must show the seller's identity and ABN (GST law), and the Operator's
  contact details belong on every rental contract. Invoices are built in a
  later phase; this makes sure the details are there when they are.

## Bond and direct debit (review fixes batch 2, 4 Nov 2026, built)

- **What the business sees:** the payments page no longer says the business
  "never sees" bank or card details. It says the business sees only the
  last digits, and nobody can take money with them (consumer law: no
  misleading statements; privacy: APP 5 notice accuracy).
- **Bond paid twice:** the app now stops a Renter paying the bond twice on
  Stripe's page, and stops staff recording cash while a bank debit for it
  is still clearing (consumer law: no taking more than agreed).
- **Bond owed back:** a bond that arrives after a booking was cancelled is
  shown as "Bond to refund" until refunded. Refunds and disputes made in
  Stripe are recorded on the bond by themselves (record keeping). Refunding
  a cash bond by hand comes with Phase 4 slice 7 (launch checklist).
- **Old direct debits:** a direct debit the Renter replaced is cancelled at
  Stripe straight away (Stripe's terms and the Direct Debit Request: only
  the account the Renter chose may be debited).
- **Stripe's copy of the Renter:** a corrected name or email is sent to
  Stripe, so direct-debit notices Stripe sends reach the Renter, not an old
  inbox (privacy: APP 10, keeping personal information accurate; and the
  advance notice of debits the Direct Debit Request promises).
- **Test payments on the live site:** the live site refuses Stripe's test
  key, so a fake test card can't "pay" a bond there.

## Logins and server safety (review fixes batch 3, 5 Nov 2026, built)

- **Security of personal information (APP 11):** a signed-in device can
  no longer switch the authenticator off, copy its code, or change the
  password; a password reset emails the owner; sign-ins, wrong codes and
  locks are all recorded (record keeping).
- **Logs:** login and page errors no longer write names, emails, phone
  numbers, licence numbers or sign-in codes into the hosting logs, which
  are kept by a US company (rule 7; APP 8, data sent overseas).
- **Admin access:** the admin site can no longer read the "How to pay"
  bank details businesses type in, as the privacy notes already said, and
  can't change a business's GST status, timezone or Stripe details.
- **Email service's terms:** reset emails are limited to 3 per login an
  hour, so a login's inbox can't be flooded and the shared email account
  isn't put at risk.
- **A paused business:** its Renters can still pay their bond and set up
  their direct debit (the money goes to the business's own Stripe); its
  other links stop. Consumer law: a Renter isn't blocked from paying
  what they owe.

## Signing and documents (review fixes batch 4, 5 Nov 2026, built)

- **What is signed is what was shown (Electronic Transactions Act s 10,
  reliable method; consumer law, unfair terms):** at a handover, return or
  swap the Renter sees the saved kilometres, fuel and keys and the exact
  sentence the report keeps; the swap form is shown in full, with the
  damage found on the car handed back. A fingerprint of what was shown is
  checked under the lock that issues the report; anything changed in
  between is refused, not signed.
- **Signing by typing a name (accessibility, WCAG 2.1.1):** offered on the
  business's phone too; the typed name must be the Renter's own, and the
  report says it was typed.
- **Copies (record keeping, consumer law):** every emailed copy of a fixed
  document is recorded (sent, failed, or no email on file); nobody is told
  a copy went when it didn't, and the business can email it again (the
  same stored PDF, never a new one).
- **Who had the car (record keeping, fines):** possession starting and
  ending is its own line in the history.
- **Font licence:** Noto Sans is under the SIL Open Font License 1.1,
  allowed for fonts by Abhi (5 Nov 2026). It may be embedded in documents
  freely; the licence text is kept with the font files
  (apps/web/assets/fonts/OFL.txt). Nothing to disclose to Renters.
- **Not in this batch:** the signing pages' privacy notice and the other
  privacy items there (A3-9, A3-10, A3-11) come with batch 5.

## Logs

- Error logs (Vercel) hold only the kind of error and, for a database
  error, its code and constraint: never the error's message, which can
  quote the values written (addresses, emails, a password hash). One
  shared helper does this, `describeErrorForLog` in packages/core. The
  privacy policy can say logs contain no personal information beyond
  record IDs.

## Emails

- Sign-in, reset and new-device emails are transactional. The Spam Act
  2003 does not require an unsubscribe link for them. Any marketing
  email later needs consent and an unsubscribe link.

## Libraries used (library swap, 1 Nov 2026)

- Every library added is MIT or Apache-2.0, which allow commercial use. None
  is AGPL or "source available" (ua-parser-js was avoided because it is now
  AGPL). The list with reasons is in docs/plans/library-swap.md.
- Apache-2.0 asks that its licence notice travels with the code. Fuse.js
  (typo suggestions) is Apache-2.0 and is sent to browsers; Playwright is
  Apache-2.0 but only used for testing. A "third-party licences" page or
  file must be in place before launch (docs/launch-checklist.md).
- No library receives personal data: they all run on our servers or in the
  browser. The breached-password check sends only the first 5 characters of
  a fingerprint of the password to Have I Been Pwned, as before.
- A third-party licences file is now generated with each app's build
  (public/third-party-licences.txt, every shipped library with its licence
  and notice files). It still needs a link from the terms or privacy page.
- Test-only tools with other licences, never shipped: axe-core (MPL-2.0),
  LocalStack (Apache-2.0, a Docker image). Build-time and server-only pieces
  under LGPL-3.0 (Next's image resizer, libvips), MPL-2.0 (the CSS compiler)
  and CC-BY-4.0 (browser-support data) are unmodified and not sent to
  browsers, so they place no duty on our code.
- Photos: shrinking on the phone also drops the location details phones
  add to photos, which is good for privacy (APP 11).

## Coming with later features (check when built)

- **Access requests and damage:** "Download everything we hold" does not
  yet list damage records and claims linked to the Renter. Add them before
  launch (also in docs/launch-checklist.md), as they are about the Renter.

- **Identity documents (licence scans):** collect only what is needed,
  and say why in the privacy notice shown to Renters when collected
  (APP 5). Every view is logged (rule 8). Decide retention periods.
- **Retention:** how long Renter data, photos and documents are kept
  after a rental ends, and the scheduled deletion that enforces it
  (rule 13). Tax law needs invoices kept for 5 years.
  Handover and return photos are evidence (damage, insurance claims,
  fines), so decide with the lawyer how long full-size photos must be
  kept; after that, keep only the small copies inside the PDFs, or delete
  them. The clean-up then runs on its own.
- **Direct debit (BECS):** Stripe's mandate wording must be shown and
  accepted; check the DDR service agreement rules before building rate
  changes (already an open item).
- **Fines:** nominating a Renter as driver uses state forms and
  statutory declarations. Check each state's rules before building.
- **Rental contracts:** Operators' own terms, but the platform's
  signing flow must produce a valid electronic signature (Electronic
  Transactions Act 1999). Unfair contract terms law applies to standard
  form contracts.
- **SMS:** the Spam Act applies to text messages too.
- **Renter links:** a Renter never makes an account, so the privacy
  notice has to be shown on the link page itself.
- **Product name:** check PintoFleet is free (ASIC business names, IP
  Australia trade marks, domain). Already an open item.

## Documents we will need

- Privacy policy (PintoFleet, covering Operators and Renters).
- Terms of service for Operators, including a data processing section.
- A privacy notice Renters see when they first open a link.
- A data breach response plan.

## Review fixes batch 5: privacy and records (5 Nov 2026)

- **Retention (APP 11.2), decided 5 Nov 2026:** a Renter's rental and
  money records are kept 7 years after their last rental ended (or after
  they were added, if they never rented). Then a nightly job removes their
  personal details (name, contact, date of birth, addresses, licence,
  emergency contact, notes, submitted forms, link emails, signing evidence,
  typed names) and bins their signed PDFs, reports, invoices, photos and
  licence scans (gone for good 30 days later). Money lines, invoice
  numbers and the history stay as amounts and events. Nothing is removed
  while money is owed either way, a bond is held, a damage matter or claim
  is open, or a booking or car is out. **Lawyer to confirm 7 years before
  launch** (launch checklist).
- **Known limits of the removal, for the lawyer:**
  - free text the business typed into records that are never changed
    stays: a money line's description or reference ("transfer from J
    Smith"), a bond movement's note, a change of terms' reason and a car
    swap's reason (rules 11 and 12). Other free text the business typed
    (rental and checklist notes, cancellation and override reasons, damage
    descriptions, claim notes) is cleared or replaced with "Removed";
  - the Renter's customer record and direct debit on the business's own
    Stripe account are not deleted by us: the business deletes them in
    Stripe if it wants (Stripe keeps payment records for its own legal
    duties).
- **Collection notice (APP 5), one wording everywhere:** on the details,
  signing and payments links; a short line on the business's phone before
  signing; emailed to a Renter added at the counter (a service message
  about their own details, not marketing, so the Spam Act allows it; it
  names the business). Without an email, the business is told to show or
  print it. Wording to be checked by the lawyer.
- **Each business's own privacy policy:** a link in Business details,
  shown in the notice; the template (docs/legal/renter-privacy-policy-
  template.md) now covers proof of signing, direct debits, what emails
  carry and the real keeping times.
- **APP 12 "everything we hold":** now a zip of the full workbook and the
  documents and scans themselves; staff names show as "the business".
- **APP 11 security:** photos never keep where they were taken; browsers
  keep no copy of files opened through view links; the handover phone
  forgets checklists when they end, after 7 days, and at sign-out.
- **Logs:** "How to pay" bank details are no longer written into the
  settings history; the cars list download is logged; a signing-page
  failure never logs the Renter's internet address.


## Handovers without insurance or rego on file (batch 7)

- A handover stops when the app holds no insurance or rego covering the car
  that day, unless the business types why the car goes anyway (decision 2).
  The reason is kept with the checklist, never in the Log, and is blanked
  with the Renter's other details after 7 years. Letting an unregistered or
  uninsured car go is the business's call and risk; the app records that it
  was told. Worth a line in the terms of use (the business is responsible
  for its cars being registered and insured).
- Invoices after a car swap name the car on each charge, so the Renter can
  see which car a charge was for (consumer law: clear tax invoices).

## Cars and Renters pages (7 Nov 2026 look, built)

- **Licence number off the Renter's page and lists** (Abhi, 7 Nov 2026):
  the page and the Renters list show a licence's type, state, class and
  expiry only. The number is still held (fines nominations need it) and is
  in the Edit licence form, which the Operator opens on purpose to change
  it. Less on screen means less seen over a shoulder or in a screenshot
  (APP 11, keeping personal information secure). The Review what they sent
  page still shows the number the Renter typed, so it can be checked
  against their photo before it is approved.
- **Licence photos** are only "on file" on the Licence tab: no pictures on
  the page; Open front or Open back fetches one through the same 5-minute
  link, written to the Log as before (rule 8).
- **Lists show the phone, never the email**, and the Renters export no
  longer includes the email either: less personal information leaves the
  app in a spreadsheet (APP 11). The export is still logged.
- **Call, Text and Email** on a Renter's page open the Operator's own phone
  or email app; the app itself sends nothing, so no Spam Act question
  arises from these links (the Operator's own messages are theirs to send).
- Nothing else to disclose: the pages show the business's own records to
  the business only, scoped to it (rules 1 and 2).

## Business Renters, slice 1: foundations (7 Nov 2026, built)

Nothing new is shown or collected yet; these notes cover what the database
now holds ready for the next slices (docs/plans/business-renters.md, Legal).

- **Drivers are individuals.** A business Renter's drivers are ordinary
  person Renters, with the same privacy handling (APPs 3, 5, 11, 12), no
  admin access (rule 5) and nothing personal in the Log (rule 7). The
  privacy notice wording for drivers (their name, signature and the car's
  use are shared with the business they drive for) is needed before slice 2
  sends a driver a details link.
- **A business's contact details are personal information too** (and a
  sole-trader-style business name can be a person's name): held and removed
  like a person's.
- **Record keeping (APP 11.2 and tax records).** The seven-year removal now
  counts driving: a driver is kept while they have a car, a booking, or a
  current link to a business, and for seven years after the last of their
  rentals, time with a car, or link. A business rental's signed reports,
  photos and typed names are binned only once the business and every driver
  who had the car are past their seven years, so neither party's evidence
  is lost on the other's clock. Licence scans of a driver are held while
  they have a booking or car out, and counted from the last car they gave
  back. Money lines, invoices and statements are never touched (5 years at
  least).
- **No hold without end.** A current link between a driver and a business
  holds back both Renters' seven-year removal (Abhi, 7 Nov 2026: a current
  link means a current customer). It can't become an endless hold on a
  Renter the business no longer works with: neither side can be archived
  while the link is current, and an archived Renter can't be linked. Once
  the business removes the link (and then may archive), the seven years run
  from that day.
- **Fines (Phase 6).** Each possession now records the driver who signed for
  the car as well as the Renter who pays, so a "who had this car at T"
  answer for a business's car names the driver then, never a later one.
- **ABN.** Checked with the ATO's checksum in the database too (it proves
  the shape only, not whose ABN it is; ABN Lookup is a later step).

## Business Renters, slice 2: businesses and their drivers (8 Nov 2026, built)

What the Operator app now collects and shows (docs/plans/business-renters.md,
As built slice 2).

- **A business's details** (legal name, trading name, ABN, contact's name,
  email and phone, business and postal addresses) are typed by the Operator
  (decision 11). The contact's details are personal information: never
  written into the Log (only which detail changed), no admin access (rule
  5), included in "Download everything we hold" for the business, and
  removed seven years on as for a person. The contact is emailed the
  privacy notice when the business is added (APP 5), as a Renter added at
  the counter is.
- **Drivers are told what the business sees (APP 5).** When a person is
  added as a business's driver (new or already on file) they are emailed
  the privacy notice, which now has a paragraph for drivers: the business
  sees their name, their signature when they take or bring back a car, and
  which car they had when with anything that happened to it then (damage,
  tolls, fines); the Operator never gives the business their licence, date
  of birth or address. The same paragraph shows on their details link.
  Someone new is collected from directly (APP 3.6): the Operator types only
  their name and a phone or email; they add their licence and photos
  through their own details link. Needs the lawyer's check with the rest of
  the notice (launch checklist).
- **What the Operator's screens show of a driver** on the business's page
  is their name, phone, the licence's kind, state and expiry and its
  standing, never its number or photos (rule 8; licence photos open only
  from the driver's own Licence tab, every view logged).
- **Everything we hold (APP 12).** For a business: its details, its
  drivers' names (when added and removed) and the driver of each rental by
  name, all its rentals' money, signing records, damage and documents;
  never a driver's licence, date of birth or address. The documents include
  the handover and return reports its drivers signed (their name and
  signature): the plan's approved rule. For a driver: also the businesses
  they drive or drove for, each time they had one of a business's cars, the
  reports and swap forms they signed then, and damage found when they
  brought it back; never the business's money.
- **Do not rent and archive.** Do not rent on a business stops its new
  bookings only; its drivers are not marked (they may be blameless). A
  person marked Do not rent can't be added as a driver. A business with
  current drivers, or a person who drives for one, can't be archived until
  the link is removed, so the current link's hold on the seven-year removal
  always belongs to a current customer (slice 1 note, "No hold without
  end").
- **Spam Act.** The privacy notice and details link emails to drivers and
  the business's contact are transactional, about their own rental
  relationship; no marketing.
- **Overseas disclosure.** Unchanged: a driver's or contact's details go to
  the same services as any Renter's (Postmark for email, AWS Sydney for
  storage, Google for the address box).
- **For the accountant (slice 5):** a sole trader's ABN on a person Renter
  (decision 8) is not collected yet; it comes with the invoices that print
  it.

## Business Renters, slice 3: renting to a business (8 Nov 2026, built)

- **Signing for a company (Electronic Transactions Act 1999, s 10; plan
  decision 3).** A business's contract (and any change of terms) is signed
  through the link by a person who gives their full name and position and
  ticks "I am authorised to sign for [legal name]". The link still goes to
  the business's contact's email and needs the code emailed there, so the
  signer is identified the same way as a person; their name, position and
  the exact ticked words are kept with the evidence and printed on the
  signing record page of the PDF. The app can't check that the person
  really holds authority: that is the business's statement, as on paper.
  For the lawyer (already on the list): whether this is enough for a
  company (Corporations Act s 127 covers signing by directors; anyone else
  signs as an agent), and whether the business contract should say who may
  sign.
- **The business contract is the Operator's own template** (decision 10):
  the starter has no legal wording, only a note where the Operator writes
  who is responsible for anyone else who drives and for naming the driver
  on a fine (decision 5). Unfair contract terms law applies to standard-form
  contracts with a small business: the lawyer checks the Operator's terms
  (launch checklist).
- **The driver signs for the car (rule 15).** At the handover, return and
  swap, the typed name must be the driver's, never the business's; the
  accepted words name both ("I, Sam Lee, received this car for Acme
  Rideshare Pty Ltd on …"), so the report proves who had the car for whom.
  Possession records name the driver.
- **What the business sees of its driver.** The emailed handover, return
  and swap copies go to the business's contact (the Renter's email): they
  name the driver and the car, as the reports do, and the reports hold the
  driver's typed or drawn signature. They never hold the driver's licence,
  date of birth or address (the reports never did). This is what the
  driver's privacy notice already says (slice 2).
- **The driver's own copy (added 8 Nov 2026, Abhi's go).** The driver who
  signed a business's handover, return or swap gets their own emailed copy
  of each paper, worded to them ("You received 1BRT482 … for Acme Rideshare
  Pty Ltd"), from the Operator (replies go to the Operator). It goes to the
  driver's own email only, in its own email: never copied to the business,
  and the business's copy never carries the driver's email address. The
  driver is the one who signed (the report's own possession, for "Email
  again"), never whoever the rental names later. A driver with no email gets
  no copy, and the rental page says "Not emailed to the driver: no email on
  file". The papers hold nothing the driver didn't see and sign (their name,
  signature, the car, the business's name); transactional under the Spam
  Act; sent through the same email provider as every other copy, so the
  overseas disclosure is unchanged. Nothing is logged about the email but
  the try's outcome (rule 7).
- **Payments link and emails.** The payments link goes to the business's
  contact (the Renter's email), greeting them by name; Stripe's customer is
  the business, by its legal name. Transactional under the Spam Act.
- **Privacy (APPs).** No new personal information is collected. The New
  rental form and the rental page show a driver's name, licence kind,
  state and expiry and standing, never the licence number or photos (rule
  8). The Log records that a driver was named (their record id), never
  their name (rule 7).

## Business Renters, slice 4: changing the driver (9 Nov 2026, built)

- **Who had the car (fines, record keeping).** A driver change ends the
  outgoing driver's possession and starts the new driver's at the same
  instant, the new driver's signature (rule 15). The database refuses a
  car that is out changing driver any other way, and refuses two
  possessions of one car that overlap; so for any moment there is exactly
  one driver on record, which is what a fine nomination needs. Both
  checklists, both reports and both possessions are kept for good (rule 12,
  13); each counts toward that driver's own seven years (as for any
  possession, slice 1).
- **What each person gets.** The check-in report (signed by the driver who
  had the car, or saying they were not there) goes to that driver's own
  email, the business's contact and the Operator; the new driver's handover
  report to the new driver, the contact and the Operator. Neither report
  holds a licence number, date of birth or address. Each driver's privacy
  notice (slice 2) already says the business sees their name, signature and
  the car's use. Transactional under the Spam Act; the same email provider
  as every other copy, so overseas disclosure is unchanged.
- **The reason.** The Operator types why the driver changes; it is kept
  with the change and printed on both reports (so the business and both
  drivers read it), and never written into the Log (rule 7). Operators
  should keep it factual: the screen says it is printed on both reports.
  Retention (APP 11.2, slice 4 review): once every party to the rental is
  retired (seven years), the retention job replaces the reason with
  "Removed", as for the rental's other free text, and does the same for a
  car swap's reason, which had the same gap since slice 7b
  (`0058_driver_change_guards`). The reports holding it are binned with the
  rental's other papers then, as before. Nothing else on a finished change
  or swap can ever change. A cancelled change's reason may name the driver
  it would have handed the car to, who never had it and so isn't one of the
  rental's parties: since the second review of slice 4
  (`0059_driver_change_records`) it is also replaced with "Removed" when
  that driver is retired, whoever else on the rental is kept.
- **The hand-over moment (fines).** The database accepts a driver change as
  finished only within ten minutes of the moment it is written (0059), so
  the instant a fine is matched to can't be backdated by a direct write.
- **Signing.** Both drivers sign on the Operator's phone (drawn, or their
  full name typed), each checked against their own name, never the
  business's; the words each accepts are shown before signing and kept
  with the report. A drawn signature is never kept on the phone between
  pages: both sign on the last step and are sent together.
- **Consumer law and the contract.** The rent, bond and contract stay as
  they are: a driver change is not a change of terms, so the business
  doesn't sign anything new. Ask the lawyer whether the Business rental
  contract should say that the business asks for a driver change through
  the Operator, brings the car in for it, and stays responsible for the
  car (and its fines) until the new driver has signed (launch checklist).

## Business Renters, slice 5: business money documents (9 Nov 2026, built)

- **Tax invoices to a business (GST Act; ATO tax invoice rules).** A
  business's invoices and adjustment notes name it as the buyer by its
  legal name, trading name, ABN, contact ("Attention") and postal (or
  business) address, beside the Operator's own name, ABN and address, the
  date, each line with its GST, and the GST total, as before. The ATO asks
  for the buyer's identity or ABN only on a tax invoice of $1,000 or more
  (GST included); we print it on every one, so the business can claim its
  GST credits from any of them. For the accountant (already on the list):
  is the legal name the right buyer identity (we print it first, the trading
  name under it), and does naming the driver on each line matter?
- **A sole trader's ABN (decision 8).** A person Renter may have an ABN,
  typed by the Operator, checked by the ATO's checksum (the government
  ABN Lookup is a later step: decision 9) and printed under their name on
  their invoices. It is the person's personal information like their other
  details: shown on the Details tab, in "Everything we hold", never logged
  (the Log says the ABN changed, never what to). It is not on the Renter's
  own details link, so a Renter's own submission never changes it.
- **Who had the car, on a business's documents.** Each line of a business's
  invoice and statement names the car and the driver who had it then, from
  the possession records (rule 15), by name only. This is what each
  driver's privacy notice already says the business sees (slice 2): their
  name and the car's use. Never their licence number, date of birth,
  address or scans.
- **The statement across its cars is not a tax invoice.** It says so twice,
  takes no invoice number (rule 17), lists each charge's own invoice number
  against it, and keeps bonds apart ("held separately and not included").
  Issued once and kept unchanged as the business's own document, with its
  SHA-256 fingerprint (rule 12); kept as a tax record like the invoices.
- **Emails.** Invoices, receipts, credit notes and statements go to the
  business's contact (the Renter's email), greeting them by name and naming
  the business they are for, from the Operator (replies go to the
  Operator). Transactional under the Spam Act (no unsubscribe needed);
  the same email provider as every other copy, so overseas disclosure is
  unchanged. Each try at emailing a statement is kept (sent, failed, no
  address) and the send is logged by ids only (rule 7).
- **Retention (APP 11.2).** A business's statements across its cars belong
  to the business, not to one rental. When the business is retired (seven
  years after its last records, with no current drivers), the retention job
  bins their PDFs with its other records (`0062_business_statement_retention`,
  9 Nov 2026), so the drivers' names in its statements go when the business
  is retired; the documents' rows (what was issued, its fingerprint) stay. A
  retired or archived business gets no new statement.

## Weekly debits (Phase 4 slice 5, 9 Nov 2026, built)

- **Direct Debit Request (BECS).** The app debits only amounts the rental
  contract sets, under the Direct Debit Request the Renter accepted on
  Stripe's page: each rent week's rent from the second week, and a one-off
  charge only when the business chooses it for that charge. Never the whole
  balance, never more than is owing on the rental. Stripe's own emails to
  the Renter before and after each debit are the business's Stripe settings
  (decision 1 puts the account in its hands); Settings → Payments asks the
  business to leave them on.
- **One-off charges are invoice only by default (decision 2, changed by Abhi
  on 9 Nov).** Damage, excess, cleaning, towing, admin fees and anything else
  not weekly rent start as "Invoice only, don't debit"; the business can
  choose per charge to take it with the next weekly debit, now, or split over
  2 to 12 weekly debits, and the default in Settings → Payments. Why: no
  disputed charge is taken from a bank without the Renter's agreement
  (Australian Consumer Law unfair contract terms and the Renter's fair chance
  to dispute; BECS disputes run up to 7 years and the bank's decision is
  final), and it matches how businesses work (extras are invoiced or taken
  from the bond at the close). **For the lawyer:** may a business debit a
  one-off charge such as damage or excess without the Renter agreeing to
  that amount first, and what should the rental contract say for it? Until
  answered, the Settings hint says invoice only is safest.
- **Rate rises wait 30 days for a Renter paying by direct debit (decision
  3)**, as Stripe's Direct Debit Request promises notice of a change; a fall
  starts any week (decision 7). The change-of-terms form says the start
  moves to the first rent week 30 days after signing if signed late, and the
  signed PDF's record states the actual first week. Still open with Stripe:
  whether a shorter notice is enough (one constant if so).
- **Consumer law.** No surprise catch-up of missed weeks: only a week that
  started in the last 7 days is debited (decision 3); the first week is
  collected at pickup, not debited on top (decision 6); a paused rental's
  weeks are never debited later.
- **Spam Act.** Nothing new is sent by us: Stripe's emails are the
  business's, and our receipt for each cleared debit is transactional.
- **Privacy (APP 8, APP 11).** Only an amount and a description go to Stripe
  for each debit: the car's rego and the week ("Rent 1BRT482, week from Thu
  12 Nov 2026"), never a person's name, beside what slice 4 already sends
  (Stripe is covered in the privacy notices). No bank details, names or
  tokens in logs (rule 7): debits are logged by our and Stripe's ids and the
  amount only. Admin can't see any of it (rule 5).
- **Record keeping.** Debits, what each was planned from, the ledger lines
  Stripe's news made and how each one-off charge was collected are tax
  records: kept at least 5 years, only ever added to (the database refuses
  changes and deletes), and never removed by the retention jobs.

## One-off charges: told, then notice before any debit (12 Nov 2026, built)

docs/plans/one-off-charge-notice.md, approved by Abhi on 12 Nov 2026 with a
3-day notice.

- **What it does.** Every one-off charge (cleaning, damage, excess, a fee)
  gets its own tax invoice at once, always emailed to the Renter (or a
  business's contact), stating the charge, its amount and GST, the car,
  the business's phone and email, and, if it will be debited, the date and
  the last four digits of the account. Nothing is debited outside the
  window that email stated (from the day of the email plus the business's
  notice period, at least 3 days, to 7 days after), and nothing at all if
  the email didn't go. A change of how the charge is taken, or a window
  that passes, needs a new email. The database refuses anything else.
- **Lawyer to confirm (before launch):**
  - **The 3-day minimum, counted in calendar days** (an email at 23:59
    gives about 2 days 5 hours of real notice before the earliest debit),
    against the BECS Procedures and the BECS user
    guidelines (which suggest at least 14 days' notice of a debit, not
    mandatory), Stripe's BECS Direct Debit Request Service Agreement (its
    notice terms for debits of a varying amount; Stripe gives 30 days for a
    change to the agreement, and its own pre-debit email goes the day
    before), and the Australian Consumer Law (unfair contract terms, and
    whether a one-off charge such as damage may be debited without the
    Renter agreeing to the amount; until answered the default stays
    "Invoice only, don't debit", decision 2 of slice 5).
  - **The email's wording**: "It will be debited from your account ending
    3456 on or after Sun 15 Nov 2026, and no later than Sun 22 Nov 2026."
    (or "with your first weekly debit on or after …", or "in N weekly
    parts, the first on or after … and no later than …, then one each
    week"), and
    "Questions about a charge? Contact [business] on [phone] or at [email]
    before [date]." Whether it is enough as the BECS notice of the debit,
    and whether it must also say how to dispute it with their bank.
  - **The rental contract template** should say that one-off charges may
    be debited under the Direct Debit Request after notice by email.
- **Spam Act.** The invoice email is transactional (about the Renter's own
  rental), so it needs no unsubscribe; it names the business and goes from
  it, as other invoices do.
- **Privacy (APP 8, APP 11).** The last four digits are read from Stripe
  when the email is made and never stored by us (rule 7); nothing new goes
  to Stripe. The email goes only to the Renter's (or contact's) address on
  file; each try is recorded without the address. Logs carry ids only.
- **Record keeping.** Each invoice is a fixed document (rule 12); each
  email try, the notice date and who gave it (the activity log) are kept
  with the money records, at least 5 years.
- **Going live.** Charges already planned for a debit when this went live
  were emailed their invoice the first night and their notice ran from
  then. Each open rental's switch to "one-off charges invoiced at once" is
  logged as a change to its terms (rule 14). Only the dev site (made-up
  data) had any.

## Surcharges and direct debit fees (question, 12 Nov 2026)

Abhi asked whether Stripe's fees can be passed on to Renters. Card
surcharges on eftpos, Visa and Mastercard are banned from 1 Oct 2026 (RBA
standard), so if card payment is ever added for rent no surcharge may be
added. BECS direct debit is not a card scheme, but an extra "direct debit
fee" must be shown upfront in the price (no drip pricing, ACL), be in the
signed contract and not exceed the real cost (about $3.50 a debit at most).
The app adds no such fee; businesses set their rent to cover costs. For the
lawyer: confirm this, and what a business may write into its own contract.

## Database transactions not held together on the dev site (5 to 11 Nov 2026)

- **What happened.** On the dev site only, from 5 Nov (when the start-up
  login check was added) to 11 Nov 2026, the app's database transactions
  were not held to one connection, so a statement could run on a
  connection without the business it was meant for set. Row-level
  security mostly refused such statements (that is how it was found: the
  demo data stopped), but in theory one request's statement could have run
  inside another business's transaction on the same connection and read
  that business's records.
- **Why it doesn't need notifying.** The dev site holds made-up data only
  (CLAUDE.md: real Renter data never exists outside production), and
  production is not live yet. No real person's information was involved,
  so there is nothing notifiable under the Notifiable Data Breaches scheme
  and no one to tell.
- **What was done.** Fixed in `packages/db/src/client.ts`, and each app
  now refuses to start if a transaction doesn't hold together
  (docs/runbooks/database-roles.md). Keep this note as part of the
  security record (APP 11: reasonable steps to protect information).


## Money review A: Stripe and debits (10 Dec 2026)

A review only (docs/reviews/2026-12-money-review-A-stripe-debits.md);
nothing was built or changed. What it means for the legal side:

- **A debit outside what the Renter was told (finding A-05).** As the code
  stands, a charge marked "Invoice only, don't debit", or one whose notice
  date has not come, can be collected by the weekly debit when that week's
  rent was already paid another way. The Renter's invoice said no debit,
  or a later date. That would go against the notice Stripe's Direct Debit
  Request service agreement promises and could mislead (consumer law).
  **To do: fix before any real Renter is debited.** No real Renter exists
  yet, so nothing has happened and there is nobody to tell.
- **The Renter privacy notice (finding A-08; APP 5, consumer law).** On
  the payments step the Renter is told the business "never sees or keeps"
  their bank or card details. The business can see the bank's code, the
  last digits and the account name in its own Stripe dashboard. **To do:
  correct the sentence** as the Operator's page was on 4 Nov; **for the
  lawyer:** confirm the wording.
- **Records that could be wrong (finding A-01, leftover W5; record
  keeping).** A debit never sent is shown as failed with no one told, and
  a debit that clears after a Stripe account is disconnected is never
  recorded. The business's books would then differ from its bank and
  Stripe records, which it must keep right for tax (5 years). To do: the
  fixes on the launch list.
- **For slice 6 (finding A-03; consumer law).** A debit refused by Stripe,
  or over the business's own BECS limit, is not the Renter's failure. No
  "your payment failed" email and no late fee may follow from one.
- **Nothing new is sent anywhere.** The review found no bank detail,
  token or Stripe reply in logs or records, and no new personal
  information going to Stripe or overseas.
- **Not checked against the source.** Stripe's own pages (terms, pricing,
  notice rules) could not be opened in the review session and are marked
  "unverified" there. Package C of the brief must read them, with the
  address and date.
- **Which charge a payment counts against (for the lawyer, Package C).**
  The ledger counts a payment against the oldest unpaid charge first, and
  from the fix plan (docs/plans/money-fixes-before-slice-6.md) that decides
  whether a week's rent debit still goes. The rental contract or the
  statement should say so in plain words.

## Money fixes before slice 6 (10 Dec 2026)

Built from docs/plans/money-fixes-before-slice-6.md (approved by Abhi 10
Dec 2026); merged into main and on the dev site the same day.

- **A debit outside what the Renter was told (A-05) is fixed.** A weekly
  debit now only collects that week's rent and the charges the Renter was
  given notice of, each measured against what is still owing on that
  charge. "Invoice only, don't debit" is never debited.
- **Which charge a payment counts against, as built (for the lawyer).**
  Three rules, which the rental contract or the statement should state in
  plain words: (1) money from a debit counts against the charges that
  debit named; (2) a payment made by hand (cash, transfer) counts against
  the oldest unpaid charge first (Abhi, 10 Dec 2026), so a Renter with an
  older unpaid charge who pays "this week's rent" by transfer is still
  debited the rent; (3) money returned after a dispute is won counts
  against that dispute. The Renter's statement still lists charges and
  payments in date order and its balance is unchanged; only which charge
  a debit may still collect depends on these rules. **For the lawyer:**
  confirm rule 2 is fair to state and enforce (consumer law, unfair
  terms), and the wording.
- **A debit shown as failed that the bank may have paid (part 4; record
  keeping, consumer law).** When a business's Stripe account is
  disconnected, each debit still on its way is closed as failed because
  we can never learn how it ended. The business is told to check each in
  Stripe and record any that was paid. Until it does, its books may show
  a Renter owing money the bank has taken. **To do before launch:** the
  help text and the Operator terms say this is the business's job; slice
  6 must never chase a Renter (email, late fee) for a debit closed this
  way, nor for one "not sent" or "needs checking in Stripe", and must
  never send again one closed as disconnected or "needs checking" (the
  bank may have paid it).
- **A Renter told of a debit that would not go (Spam Act, consumer
  law).** The email that tells a Renter a one-off charge will be debited
  is no longer sent for an archived business, whose debits no longer go.
  Nothing can archive a business yet, so no such email was ever sent.
- **A bond on its way when Stripe is disconnected (found in review; fixed
  11 Dec 2026, docs/plans/bond-at-stripe-disconnect.md; record keeping,
  consumer law).** Before, the business could not record that bond by
  hand, so its books could not be made right. Now each unfinished bond
  payment is closed when the account is disconnected, nothing is put on
  the bond, and the business is told to check it in Stripe and record it
  by hand if it was paid (or refund it in Stripe if the rental is over).
  - **What the Renter is told.** For a bank debit that was clearing,
    their link page says "We could not confirm your bond payment of $X.
    Please contact [business]." Where they had only opened Stripe's page
    (we do not know they paid at all) it says "If you paid your bond of
    $X on Stripe's page, we could not confirm it. Please contact
    [business]." It never says the payment failed, that they paid, or
    that the bond is unpaid as a fact, because we do not know
    (Australian Consumer Law: no misleading statement about what is
    owed). The business is told the same way: a page that was only open
    is not called a payment. Until the business checks, its books may show
    bond still to pay that the Renter's bank has paid. **To do before
    launch:** the help text and Operator terms say checking these is the
    business's job, as for debits above.
  - **Record keeping.** A bond the business finds was paid is recorded
    as a normal hand entry (bank transfer or cash, with Stripe's
    reference), so a card payment reads as "bank transfer" on the bond
    until slice 6's "record this payment" keeps the Stripe payment's own
    method. The closed payment itself stays in the rental's list and in
    Settings, never deleted.
  - **Privacy.** No new personal information is collected or sent
    anywhere. The alert to AGS carries our own record IDs and counts
    only; the activity log entry carries the amount, what it was (bond
    or debit) and, for a page, whether it was open or finished.
  - **The Renter's own copy of their records (APP 12, access).** The
    "everything held" download listed every Stripe payment as "Bond
    payment" and showed one closed for a reason of ours as "Failed" with
    our internal code, which read as the Renter's bank refusing it.
    Fixed 11 Dec 2026: it says what each payment was (bond, weekly
    debit, one-off debit) and, for a reason of ours, "Not confirmed" or
    "Not sent" with a plain sentence (never "not taken", which would be
    more than we know). A bank's own refusal still shows
    as "Failed" with Stripe's reason, since that is the record held.
    Nothing was sent to any Renter in this form: no real Renter exists
    yet.
- **Alert emails to AGS (rule 7, APP 6 and 11).** The new alerts carry
  our own record IDs and counts only: no Renter name, no bank detail, no
  amount. They go to the AGS address already used for alerts, through
  the email service already listed. Nothing new goes to Stripe or
  overseas.
- **The job runs record** holds job names, times, counts and business
  IDs; no personal information. It is kept for now without a clean-up
  (docs/launch-checklist.md).
- **Stripe's terms.** Asking Stripe again for a debit reuses the same
  request key, which Stripe's own guidance describes for a lost answer;
  it cannot make a second debit. Stripe's pages could not be opened in
  this session, so how long Stripe keeps a key is still "unverified"
  (launch list); the app stops asking after 23 hours for that reason.

## Money review B: ledger, invoices and bonds (11 Dec 2026)

A review only (docs/reviews/2026-12-money-review-B-ledger-invoices.md);
nothing was built or changed. What it means for the legal side:

- **Tax invoices not issued (GST law, record keeping; findings B-01 and
  B-02).** As the code stands, a rental whose credit was taken back gets
  no further invoice, credit note or receipt, and one such rental can
  leave other rentals of the same business without their weekly rent
  invoice. Rent debits carry on meanwhile. A GST-registered business
  would then be taking payment for taxable rent with no tax invoice
  given, and a credit put back on the Renter's account ($250.00 with
  $22.73 GST in the example) is on no document. No real business or
  Renter exists yet; both are listed to fix before slice 6
  (docs/launch-checklist.md).
- **Telling a Renter they are overdue (consumer law, misleading
  conduct; finding B-03).** Today "Overdue" is shown to the business
  only. Slice 6 plans emails to the Renter and a late fee from the same
  calculation, which counts a debit that is still clearing as unpaid.
  Sending "your payment is overdue", or charging a late fee, while the
  Renter's debit is on its way would be wrong and likely misleading. It
  must be fixed before slice 6 sends anything.
- **GST across the registration day (finding B-04).** A charge's GST
  follows the date typed; the document's "Tax invoice" title follows the
  day it is issued. With a date typed across the registration day the
  two disagree (GST on the line, none shown on the paper). Fixed by
  limiting the date.
- **For the accountant.** (1) A rent week is taxed by the day it starts:
  a week starting the day before registration carries no GST for all
  seven days. Confirm that is acceptable, or the week must be split.
  (2) GST is rounded on each line; a week later part-credited can differ
  by one cent from one-eleventh of the net amount.
- **Privacy.** Nothing new is collected, shown or sent anywhere by this
  review. The proof run used made-up data in a throwaway database that
  no longer exists. The Tax Office's and Stripe's websites could not be
  opened from the session, so the tax invoice rules and bank debit
  clearing times quoted are **unverified** here.

## A credit taken back, and the nightly paperwork (11 Dec 2026)

The fix for findings B-01, B-02 and B-08 of money review B
(docs/plans/credit-taken-back-and-document-catch-up.md).

- **GST and record keeping.** Money put back on a Renter's account by
  reversing a credit that already had its credit note now gets a
  document: an invoice for the same amount and GST as the credit, its
  line naming the credit and the credit note it was on. One rental whose
  document cannot be made no longer leaves the business's other rentals
  without their invoices. This closes the two gaps recorded under "Money
  review B" above.
- **For the accountant (unverified).** Whether the document that takes a
  credit back should be titled "Tax invoice" (as built: it raises what
  is owed) or "Adjustment note" under the GST rules. The Tax Office's
  site could not be opened from the cloud session, so this is not
  checked against the source. The amounts and the GST are the same
  either way; only the title would change. On docs/launch-checklist.md.
- **Consumer law.** The amount put back is owed again but is not
  collected automatically (its week was already handled by the debit
  run). Nothing is debited without the notice the direct debit
  agreement requires; the business collects it by hand until slice 6
  shows it. No Renter is told anything new by this change except the
  invoice itself, which is emailed as rent invoices are (when the
  business has automatic emails on).
- **Privacy.** Nothing new is collected, shown or sent overseas. The new
  log lines carry our own record IDs (business, rental) and the kind of
  error only, never a name, an amount's description or a file.
- **Spam Act, third parties' terms.** No new kind of message; no change
  to anything sent to Stripe, Postmark or Amazon.


## Overdue that knows about direct debits (11 Dec 2026)

The fix for findings B-03 and B-05 of money review B
(docs/plans/overdue-and-direct-debits.md).

- **Consumer law (misleading conduct).** Overdue is still shown to the
  business only: no Renter is told anything, charged anything or
  debited differently by this change. What it changes is what the
  business is told to chase: money a bank is already collecting, or a
  charge booked for a debit the Renter was emailed about, is no longer
  called overdue, and a debit that failed is called overdue the same
  day. Slice 6 plans to email Renters and add a late fee from this same
  calculation. Two conditions for that are on docs/launch-checklist.md:
  a late fee or a "your debit failed" message may use only failures that
  came from the Renter's bank (never a debit we failed to send or one
  closed when Stripe was disconnected), and neither may happen while a
  debit for the money is on its way or before a booked debit's day.
  From the review: a debit the bank took back in a dispute now reads
  as late from the charge's own date. Before slice 6 adds a late fee,
  decide whether a fee may be counted from before the dispute (the
  Renter had paid until the bank took it back), and whether a payment
  by hand should name the charge it is for, so a Renter who paid an
  invoice on time is never told it is overdue (both on the launch
  checklist).
- **Privacy.** Nothing new is collected, stored, shown or sent
  overseas. The business sees the same people and amounts it could
  already see, on fewer or different lines. Nothing new is logged.
- **Stripe's terms.** Nothing is sent to Stripe and no debit changes.
  How many days a bank debit takes to clear or be refused is Stripe's
  to say; their pages could not be opened from the cloud session, so
  that number is **unverified**. The fix does not depend on it: it
  reads each debit's own state.
- **Record keeping, Spam Act.** No document, ledger line or message is
  added or changed.

## A payment by hand that says what it is for (12 Dec 2026)

From docs/plans/hand-payment-names-its-charge.md, approved by Abhi and
built 12 Dec 2026. What the build changes is under "As built" below;
the points above it were written with the plan and still stand.

- **Whose choice it is (for the lawyer, Package C; unverified).** The
  general rule in contract law appears to be: the person paying may say
  which debt a payment is for when they pay; if they do not, the person
  paid may choose; if neither does, the earliest debt is paid first; a
  contract can set its own order. Read from a search summary of "Must a
  creditor obey debtor's direction as to which of several debts a
  payment is to be put towards" (The Australian Professional Liability
  Blog, lawyerslawyer.net, 30 May 2012), on 12 Dec 2026; the page itself
  and the cases were not opened. If it holds, the app's "always oldest
  first" for hand payments (10 Dec) cannot honour a Renter who says what
  their payment is for. The plan lets the business record it. The
  contract or statement wording asked for above would become: "unless
  you tell us what a payment is for, it is counted against your oldest
  unpaid charge first". For the lawyer to confirm and word.
- **Consumer law.** Until this is built, a Renter who paid a newer
  invoice by hand can read as overdue on it. That is shown to the
  business only today; it must be fixed, or the late fee and Renter
  emails of slice 6 held back, before a Renter is told anything from it.
- **Privacy, Stripe, Spam Act, record keeping.** Nothing changes until
  it is built; the plan's own section covers what will.

As built (12 Dec 2026):

- **Consumer law.** The business can now record what a Renter said a
  payment was for, and the app counts it that way for the debit run,
  Overdue and "Owing since". It still relies on the business ticking:
  an unticked payment pays the oldest charge first, so the risk above
  remains for those. **To do before slice 6 tells a Renter anything:**
  the lawyer confirms the rule and the contract wording ("unless you
  tell us what a payment is for, it is counted against your oldest
  unpaid charge first"). On docs/launch-checklist.md.
- **What the Renter is shown.** A new receipt says "Payment for:" and
  the charges ticked; a statement says the same beside the payment.
  These name the Renter's own charges on their own rental (or, for a
  business Renter, its own cars), which the same documents already
  list. Nothing new is disclosed and nothing is sent anywhere new.
  Receipts and statements issued earlier are not changed (rule 12);
  a statement made later for old days shows the wording for any
  payment that was ticked.
- **Privacy.** What a payment was for is kept as links between the
  Renter's own ledger lines, each with how much of the payment went to
  that line: amounts of the Renter's own payment against their own
  charges, no new personal information, and nothing the ledger did not
  already hold in total. The activity log holds line IDs only. Nothing
  goes overseas that did not before.
- **Record keeping.** Which charges a payment paid, and how much of it
  went to each (worked out as the payment was saved; approved by Abhi
  12 Dec 2026), are kept permanently with the payment and cannot be
  changed (the database refuses); a correction is a reversal and a new
  payment, each with its own receipt. This is a firmer record than
  working it out afresh: asked later "what did this payment pay?", the
  answer is what was written down on the day.
- **Stripe, Spam Act.** Nothing is sent to Stripe and no message is
  sent to anyone by this change.
- **Access requests (APP 12), found in the third review round.**
  "Download everything we hold" lists a Renter's payments but not what
  each was for or how much of it went to each charge (it does not list
  the parts of a direct debit either). If that counts as information
  held about the Renter, the download should include it before real
  Renters exist. On docs/launch-checklist.md; unverified, for the
  lawyer.
- **Consumer law, found in the third review round (not from this
  change, no worse than before it).** After a debit is taken back by
  the bank (a lost dispute), the nightly debit run can debit a charge
  for more than the business's own list shows owing on it, even one the
  Renter paid by hand: a Renter debited for a charge they hold a
  receipt for. The total owing is right, but the Renter would be right
  to complain about that debit. **Fixed 13 Dec 2026 (approved by Abhi):
  a debit takes no more for a charge than the business's list shows
  owing on it.** What is left undebited because of it stays owing and
  is shown as overdue on the line the business sees; nothing is written
  off, and the Renter is not told anything new by this change.
- **Found in the review of the build (consumer law, for the lawyer's
  look at receipts and statements).** A statement made after a ticked
  charge was reversed still says "(for ...)" beside the payment, though
  the money then counts against the oldest charge; the reversed charge
  and its reversal are both on the same statement, so the story can be
  followed, but the wording could be clearer. A receipt for a payment
  ticked for money handed back prints Stripe's own line text. Both on
  docs/launch-checklist.md.
- **What "paid" means once ticked.** The review found, and the build
  fixed, a case where ticked money was counted against a charge nobody
  ticked. As fixed: pay what the list shows for the ticked lines and
  those lines are paid, on the screens, on the statement's running
  order and for the debit run alike, and stay paid by that money
  whatever is entered later. This matters for the Renter: a charge they
  paid and named is not debited again and not called late.
- **"For:" names what the payment paid (consumer law, for the lawyer's
  look at receipts and statements).** If two charges were ticked and
  the money only covered the first, the receipt and statement name the
  first only. They do not show the amount that went to each charge; the
  app holds it. Whether a receipt should print the amounts is on
  docs/launch-checklist.md.

## Slice 6 plan: failed payments and money owing (13 Dec 2026, planned, not built)

From the stress test of the plan
(docs/reviews/2026-12-slice-6-stress-test.md, C3 and C5). Sources and
the date each was read are there. Not legal advice.

- **Is a rental a regulated "consumer lease"? (L-01, for the lawyer
  before any real business.)** Since 12 June 2023 a lease with no end
  date is no longer outside the National Credit Code just for being
  indefinite (s 171(1A)), where the business is a company. It applies
  only to a person hiring mainly for private use, and only if what is
  payable exceeds the car's cash price, which a rental the Renter can
  end any week may never do (s 170(3)(b)). The text does not settle it.
  If a rental is regulated: a credit licence, a cap on the rent, a
  hardship process, a prescribed notice within 14 days of the first
  failed direct debit, and a 30-day default notice, and possibly a
  licence question for AGS itself. The lawyer's answer decides whether
  the contract needs a business-use declaration and what the failure
  notice must contain.
- **Late fees.** Only by the signed contract. Unfair contract terms
  law (Australian Consumer Law ss 23 to 28) covers consumer and small
  business contracts, and since 9 Nov 2023 proposing or applying an
  unfair term is itself a contravention with large penalties; a term
  that penalises one side for a breach is a listed example. The court
  cases on penalties could not be read. No source gives a safe amount.
  The lawyer checks the contract wording, fees adding up week after
  week, and whether AGS "applies" a business's term when the app adds
  the fee. The Operator terms say the business sets the amount and
  answers for it. The late fee stays off until answered.
- **GST on a late fee.** Not settled by anything that could be read
  (the tax office's site refused). The built-in late fee type charges
  GST by default. For the accountant before the late fee is switched
  on.
- **A second try, and "Debit what's owing now".** Stripe's agreement
  with the Renter says nothing about trying a failed debit again and
  promises 30 days' notice of changes to "the terms of the drawing
  arrangements". The bank debit scheme's own rules could not be read.
  The lawyer confirms the rental contract and the Direct Debit Request
  allow both, and the notice each needs. The app tells the Renter the
  day of a second try, and emails them when the business debits what
  is owing.
- **Three failed debits in a row** let Stripe cancel the direct debit
  (Stripe's service agreement). Each failed debit costs the business
  A$2.50.
- **Telling a Renter a debit was not paid.** Facts only: this debit's
  amount, what it was for, what happens next, how to pay, the business
  and its contact details (Spam Act s 17: the sender is identified;
  no unsubscribe needed for a factual message; nothing promotional in
  the email or behind its link). Never the bank's reason (privacy).
  Never a fee the contract does not provide for. The subject line does
  not say "failed" or "overdue".
- **How often and when (ACCC and ASIC debt collection guideline,
  RG 96).** Each email counts as a contact; the guideline recommends
  no more than 3 a week or 10 a month. The app holds to that per
  rental, sends to Renters only between 7:30am and 9pm, and sends
  nothing while debits are paused for an arrangement. A charge whose
  debit the bank took back is never debited again or charged a fee by
  the app. The lawyer says whether a plain failure notice counts as a
  contact, and checks the state collection laws (not read).
- **Hardship.** No general duty was found outside credit law. The
  Operator help text says a business can pause a rental's debits,
  which stops second tries, emails and late fees.
- **Credit reporting.** The app reports nothing to any credit
  reporting body and builds no export for it. A business that wants to
  must take its own advice (Privacy Act Part IIIA; a rental business
  can be a "credit provider" even when small).
- **Privacy.** The Owing list is personal information: the business's
  Users only, AGS admin none, nothing in logs. Notice records keep
  which debit, who was told and when, never the address or the text.
- **Records.** Notices, second tries and late fees are kept with the
  ledger for 7 years.
- **Could not be read (13 Dec 2026):** the payments network's bank
  debit procedures, the High Court's penalty cases, the tax office's
  rulings, and the privacy, communications and competition regulators'
  own guidance pages. Everything resting on those is marked
  "unverified" in the stress test.

## Slice 6 step 6a: what is kept about a debit's outcome (13 Dec 2026, built)

Checked as part of the review of step 6a
(docs/plans/phase-4-slice-6.md, "What 6a built"). Not legal advice.
Nothing new needs disclosing to Renters or businesses.

- **What is newly kept (Privacy Act, APP 3 and 11).** For each direct
  debit: how a failure arrived (refused by Stripe, reported by the bank,
  ours, or not known), the time Stripe says it cleared or failed, and
  when a debit "not sent" became final. All about a payment already
  held; no bank details; nothing new is collected from the Renter. The
  failure reason is kept only as Stripe's short code. Stripe's free
  text, which could name a person or a bank, is never saved or logged
  (the app checks the code's shape and so does the database). The
  activity log holds the code and how it arrived, nothing more. Server
  logs name our own payment ID or Stripe's payment ID only.
- **Accuracy (APP 10).** A payment is now dated the day Stripe says it
  cleared, which is more accurate than the day the app noticed. Where
  Stripe cannot give the time, the pages say "recorded as cleared on",
  not "cleared on". How a failure arrived is recorded as "not known"
  where it is not known, never guessed.
- **What a business is told about a Renter (Australian Consumer Law,
  misleading statements; defamation risk).** The wording for the usual
  bank refusal no longer says "often not enough money". Stripe's own
  pages give two causes for that code (not enough money, or the payment
  was stopped) and do not say which is likelier, so the app says "for
  example not enough money, or the Renter stopped it". A refusal by
  Stripe over the business's own limit is never worded as the Renter's
  bank refusing. A reason the app has no words for is never shown as a
  code.
- **The Renter's own copy of their records (APP 12).** Still plain
  words, never a code. "Ended" now shows Stripe's own time of the
  outcome where that is held.
- **Sent overseas (APP 8).** One new question is asked of Stripe (its
  list of the business's payment events, to find the time a debit
  cleared). It sends Stripe nothing it does not already hold. Stripe is
  already disclosed.
- **Stripe's terms.** Reading a connected business's events as the
  platform is ordinary use of Stripe's interface. Nothing found against
  it.
- **Spam Act.** No message is sent to anyone by step 6a.
- **Records.** The new facts sit on the payment and in the activity log
  and are kept with the ledger (7 years).
- **For the accountant, before step 6f** (docs/launch-checklist.md,
  "Slice 6 step 6a"): a payment dated the day it cleared can fall
  before a statement already issued. Issued statements never change and
  balances are always added up from the ledger, but one statement's
  closing figure is then not the next one's opening figure. This was
  already possible for a payment recorded by hand with an earlier date.

## Slice 6 step 6b, part 1: telling people about a payment not paid (13 Dec 2026, built)

Plan and choices: docs/plans/phase-4-slice-6.md ("What 6b built, part
1"). Only the test inbox exists today; nothing reaches a real Renter
until Postmark is switched on at launch (docs/launch-checklist.md).

- **Who is emailed, and about what (Privacy Act, APP 6).** A Renter is
  emailed only about their own payment to the business they rent from,
  at the email address they gave that business, which is the purpose it
  was given for. A business Renter's contact is emailed, never its
  driver. The business is emailed about its own Renters only, one
  business at a time (rule 3); its email names the Renter, the car, the
  amount and the reason, and goes to the business's own address
  (Business details, or the User's sign-in email) by ordinary email,
  which may be a shared inbox: said in the Operator help text when that
  is written.
- **The app emails Renters in the business's name, by itself.** There
  is no switch to turn these emails off (pausing a rental's debits
  stops them for that rental), and the business's own "How to pay" text
  goes out as typed. Both go in the Operator terms and help text
  (launch checklist).
- **A reason that is sensitive (APP 3 and 11).** Where the bank says
  the account holder may have died, the business's email does not say
  so ("The reason is on the rental's page"): an inbox can be shared or
  forwarded, the rental's page needs a sign-in. The Renter's email
  never carries any bank reason.
- **What is kept (APP 11, rule 7).** A notice row keeps which payment
  or direct debit, which reader, the failure's code, its state, when it
  was sent, how many tries, and the wording version. Never the address
  or the text. "Sent" means handed to the email provider: a bounce is
  not read back (launch checklist). The
  activity log and the server logs carry our own record IDs only. The
  email itself is held by the email provider (Postmark, already
  disclosed; test inbox until launch).
- **Accuracy (APP 10; Australian Consumer Law ss 18 and 29).** The
  Renter is told facts about one payment: its amount, what it was for,
  that their bank did not pay it, that it will not be tried again
  automatically, and how to pay. No bank reason (the app does not know
  it for sure), no total owing, no fee, no word "overdue", no
  consequence threatened. The email is not sent at all when the payment
  was paid or put right before it could go. A failure that was Stripe's
  limit, the business's doing or ours never emails the Renter. "Your
  direct debit has ended" is said only for a debit taken under one,
  never for a bond paid on Stripe's page. The reasons shown to the
  business are the bank's codes as Stripe passes them on, not checked
  by anyone: its screens word them as what the bank says. A payment
  whose outcome is not known is headed "to check", never "not paid".
  Known limit: where one instalment of a split charge failed and was
  then paid by hand, the Renter can still be emailed that the debit was
  not paid (true of the debit, but already made good).
- **A reason about the account holder.** After a failure where the bank
  says the account holder may have died, the Renter's address is never
  emailed: not about the debit, and not about the direct debit ending
  with it.
- **Debt collection guideline (ASIC and ACCC, RG 96).** An email about
  a missed payment is treated as a contact about a debt. So: only
  between 7:30am and 9pm on the business's clock on weekdays and from
  9am at weekends (the guideline gives these hours for phone calls and
  none for email; the app keeps them for email); at most 3 in any 7
  days and 10 in any 30 for a rental, counted on the app's own emails
  actually sent (it cannot know of the business's calls or texts); held
  for good past that, and the business told.
  Not checked by the app, for the lawyer (launch checklist): national
  public holidays (the app keeps no holiday calendar, a decision of
  this plan); the Renter's own timezone when it differs from the
  business's; and that the limits are counted per rental, where the
  guideline counts contacts with a person (a Renter with two rentals
  from one business could get up to twice as many).
- **Hardship.** Pausing a rental's debits stops these emails for it;
  the row says so. Said in the Operator help text when that is written.
- **Spam Act 2003.** The emails are factual messages about an existing
  agreement, with no offer or promotion, and name the business with its
  phone or email (s 17). A business with neither in Business details
  sends its Renters none of these emails; its screens say why and to
  call instead. The payments link in the Renter's email is
  the way to make the payment the email is about, not an offer. The
  lawyer confirms this reading before real sending (launch checklist);
  if it is not accepted, an unsubscribe is needed.
- **The payments link.** Single-purpose, expiring, revocable, only its
  hash stored, a one-time code on a new device (rule 26). Issued by the
  system and logged as such. It replaces the rental's earlier payments
  link, as any new one does. If its email does not go, it is cancelled
  at once.
- **A third party's terms (Stripe).** Stripe is understood to send the
  customer nothing when a debit fails, so these emails should not
  double up on Stripe's; checked in Stripe's sandbox before launch
  (launch checklist).
  Listening for one more event (`payment_intent.canceled`) is ordinary
  use of Stripe's interface.
- **Records.** Notice rows are kept with the ledger (7 years) and are
  never hard-deleted.
- **Sent overseas (APP 8).** No new recipient: the email provider and
  Stripe are already disclosed. New: the email provider now carries the
  fact that a named Renter's payment was not paid, and to the business
  the reason. The privacy notice's list of what the provider handles is
  checked against this before launch (launch checklist).
- **Renters who share an email address** (a couple, a family business)
  each get their own email at that address; nothing in one names the
  other.

## Slice 6 step 6b, part 2: recording and ticking off a failed payment (13 Dec 2026, built)

Plan and choices: docs/plans/phase-4-slice-6.md ("What 6b built, part
2"). Nothing here sends anything to a Renter.

- **"Checked" is the business's own statement (Australian Consumer Law
  s 18; APP 10).** After a disconnect the app cannot see the business's
  Stripe account, so it cannot verify a tick. A wrong tick ends the
  Renter's "we could not confirm your bond payment" line and leaves the
  charge showing as owing, so a Renter who did pay could be chased. The
  question asked before the tick says it takes the row off for good,
  adds nothing to the rental, and what to do if it was paid. There is no
  un-tick (launch checklist). The Operator terms and help text must say
  the tick is the business's statement that it looked in Stripe.
- **A Stripe page the Renter can still pay on** cannot be ticked off
  until its hour at Stripe is over, so a tick is never said of a page
  that may yet be paid.
- **"In Stripe" is also the business's statement.** The entry keeps the
  payment's own method, so the Renter's receipt and statement say
  "Direct debit" or "Card" for money the business says it found in
  Stripe. It is recorded for exactly the payment's amount, by a named
  person, logged, and can be reversed. Where Stripe is disconnected, a
  refund made in Stripe later will not show in the app; the row says so
  and tells the business to correct the entry by hand.
- **Counted once (accuracy of the Renter's account).** A payment is
  tied to one standing entry, under the rental's lock and by the
  database. A debit that Stripe may still report as paid ("Not sent to
  Stripe") can never be tied to a hand entry, so its money is never on
  the ledger twice.
- **What is kept (APP 11, rule 7).** `payment_checks` keeps which
  payment or Stripe page, which rental, which entry, who and when. The
  activity log keeps our own record IDs, the amount and what it was for.
  No bank details, no names. The rental's page shows the User's name
  beside "Checked" and "Recorded by hand" to the same business only
  (row-level security; the admin app has no access).
- **Records.** Rows are added to, never changed or removed, and are
  kept with the ledger (7 years).
- **Sent overseas (APP 8).** Nothing new: no new recipient and nothing
  new sent to an existing one.
- **Spam Act, a third party's terms.** No message is sent; nothing new
  is asked of Stripe.

## Slice 6 step 6c, part 1: the second try and the re-send (19 Dec 2026, built)

Plan and choices: docs/plans/phase-4-slice-6c.md ("What part 1 built").
The questions already with the lawyer stand (docs/launch-checklist.md,
"Slice 6 plan, stress-tested"): whether the rental contract and the
Direct Debit Request allow a second try on a new day, and what notice it
needs. Until they are answered no live business uses it; the setting
can be 0.

- **A second try is a new debit the Renter was told about (Stripe's
  BECS Direct Debit Request service agreement; Australian Consumer Law
  s 18).** Only where the bank gave no reason, once, never a third
  time. The Renter's email states the day ("on or after") and the last
  day, and Stripe sends its own notice before each debit. It takes no
  more than the first debit asked for and no more than is still owing,
  so money paid another way in the meantime is never taken twice.
- **The failure email is the notice for a one-off charge.** A one-off
  charge is part of a second try only if that email went at least the
  rental's notice days (never under 3) before the day; the database
  refuses it otherwise. Where it is left out, the email says so by name
  ("but not for: ..."), so the Renter is never told a charge will be
  debited that will not be, or debited for one they were not told of.
  For the lawyer with the one-off notice wording: that an email about a
  failed debit may also serve as the notice of the new day.
- **A second try waits for the Renter's email about the failure (Abhi,
  29 Dec 2026).** It is made the first night after that email has gone,
  on or after its day, so the Renter has heard and had the chance to
  put money in the account before their bank is asked again (found in
  the review, finding C2: before this a short setting could have the
  second try made first). The database refuses a second try while that
  email is still waiting. Where the email ends without being sent (no
  email address, held by the limits or a pause, given up after 3 days)
  the second try of the rent is still made: the week was already
  scheduled under the direct debit, and the Renter is then told by
  Stripe's own notice and by nothing from us. Flagged for the lawyer
  with the question above.
- **"Will not start a new try after [day]" (Australian Consumer Law
  s 18).** The email's last day is the last day the app asks the bank.
  The money can leave the account a banking day or two later, so the
  email never calls it the last day of the debit itself. For the lawyer
  with the wording.
- **Nothing is promised that will not happen.** The email gives no day
  for a try the rental is no longer open for, says "if you have set up
  a new direct debit by then" when the same email says the direct debit
  has ended, and speaks of "this debit's part" of a charge left out, so
  a charge split over weeks is not said to be dropped.
- **A re-send is ours, never the Renter's.** A debit that never reached
  Stripe is sent once more as a new debit; the Renter is not emailed
  about a failure that was not theirs and nothing counts against them.
- **Telling the Renter (Spam Act s 17; the debt collection guideline).**
  The email stays a factual message about this payment: the day of the
  next try, never the bank's reason, a total, a fee or "overdue". The
  limits of step 6b (hours, 3 in 7 days, 10 in 30) are unchanged. A
  failed second try is one more email inside those limits.
- **Hardship.** Pausing a rental's debits still stops everything: a
  booked try waits and lapses after its 7 days, and the Renter's email
  is held. The page says by when debits would have to be resumed.
- **What is kept (APP 11, rule 7).** `debit_retries` keeps which debit,
  which rental, the kind, the day, what became of it, the debit it made
  and when the Renter was emailed the day. The activity log keeps our
  record IDs, the kind, the day and the outcome. No names, addresses,
  bank details or Stripe free text. Each business's own (row-level
  security); the admin app has no access.
- **Records.** Rows are never removed and are kept with the ledger
  (7 years).
- **Sent overseas (APP 8), a third party's terms.** Nothing new is sent
  to Stripe beyond the debit itself, which is asked for exactly as a
  first debit is. Whether Stripe charges its failed-payment fee again
  for a second try that fails is still to confirm with Stripe; the
  setting's hint tells the business a fee applies to each failed debit.

