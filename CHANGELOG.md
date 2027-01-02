# Changelog

## [0.35.5](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.35.4...v0.35.5) (2027-01-02)


### Features

* **app:** show what changed in a version, by its number or after an update ([#363](https://github.com/Ryuu3rs/storyhoard-extension/issues/363)) ([ce97a46](https://github.com/Ryuu3rs/storyhoard-extension/commit/ce97a4614b831792369aa9ce506dcccd649a2b1b))
* **discover:** four layouts over one list of picks, without the titles you know ([#365](https://github.com/Ryuu3rs/storyhoard-extension/issues/365)) ([50eda9d](https://github.com/Ryuu3rs/storyhoard-extension/commit/50eda9dda768bf1128a36d2d0c887416e5861be8))
* **library:** ask whether two titles of one site are the same series ([#370](https://github.com/Ryuu3rs/storyhoard-extension/issues/370)) ([4c2cebe](https://github.com/Ryuu3rs/storyhoard-extension/commit/4c2cebe54a081602f0c84a1faafbbf0afb25d8fa))
* **popup:** check for new chapters from the popup ([#371](https://github.com/Ryuu3rs/storyhoard-extension/issues/371)) ([f445069](https://github.com/Ryuu3rs/storyhoard-extension/commit/f4450690621522f6a6d0da20b3ffea59e4e18667))


### Bug Fixes

* **anilist:** adult covers, followed series left out of the import, and the cover after Undo ([#367](https://github.com/Ryuu3rs/storyhoard-extension/issues/367)) ([eb1a5a1](https://github.com/Ryuu3rs/storyhoard-extension/commit/eb1a5a18ddf2077f68598515f3bdba003a89bd32))
* **anilist:** ask once a day about covers of adult series, and fold equal lines in the support log ([#380](https://github.com/Ryuu3rs/storyhoard-extension/issues/380)) ([f7da29e](https://github.com/Ryuu3rs/storyhoard-extension/commit/f7da29e4a4b41addd3c11c79c5af9e859a0dd62d))
* **discover:** act only on titles on the screen, and answer one card per click ([#378](https://github.com/Ryuu3rs/storyhoard-extension/issues/378)) ([da05187](https://github.com/Ryuu3rs/storyhoard-extension/commit/da0518755d2db07a7ae04934176b8b35dcdfc1ff))
* **library:** never take one stray number far above the list for the latest chapter ([#374](https://github.com/Ryuu3rs/storyhoard-extension/issues/374)) ([fe41ddd](https://github.com/Ryuu3rs/storyhoard-extension/commit/fe41ddd696b8a7a892b8975446df55b421bc844a))
* **library:** open the read chapter on Resume when the title came through the account ([#375](https://github.com/Ryuu3rs/storyhoard-extension/issues/375)) ([95a3261](https://github.com/Ryuu3rs/storyhoard-extension/commit/95a326126e5486f2c6e83388b666d7a136fcc48d))
* **library:** resume at the new address after two copies of a series are joined ([#381](https://github.com/Ryuu3rs/storyhoard-extension/issues/381)) ([264bdd6](https://github.com/Ryuu3rs/storyhoard-extension/commit/264bdd63cdbd6c49f7ec00e9c41f5530a59637a8))
* **sources:** add a new title on a site whose chapter links are not known yet ([#366](https://github.com/Ryuu3rs/storyhoard-extension/issues/366)) ([8066c82](https://github.com/Ryuu3rs/storyhoard-extension/commit/8066c8262cd3b5de66ae03cd0d8aa34ff719bc20))
* **sources:** keep pasted series apart and tell the truth about a check in the popup ([#379](https://github.com/Ryuu3rs/storyhoard-extension/issues/379)) ([ae61109](https://github.com/Ryuu3rs/storyhoard-extension/commit/ae611095e4b7e3862da393ef15d365aedcfbbfe6))
* **sources:** read chapters that a site groups by volume ([#377](https://github.com/Ryuu3rs/storyhoard-extension/issues/377)) ([9b6ee38](https://github.com/Ryuu3rs/storyhoard-extension/commit/9b6ee381dd0f41fb50db959364edd3c6bdc000df))
* **sources:** save a title under its own name when its chapter link is pasted ([#368](https://github.com/Ryuu3rs/storyhoard-extension/issues/368)) ([555c924](https://github.com/Ryuu3rs/storyhoard-extension/commit/555c924e14dbc4ecba6fdaa008552565b301a076))
* **sync:** keep a title by hand on every device that does not know its site ([#372](https://github.com/Ryuu3rs/storyhoard-extension/issues/372)) ([a9b8387](https://github.com/Ryuu3rs/storyhoard-extension/commit/a9b8387223ef69becca66cf81abea06ea370c1ed))

## [0.35.4](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.35.3...v0.35.4) (2026-12-29)


### Features

* **anilist:** ask which series a doubtful AniList link means ([#360](https://github.com/Ryuu3rs/storyhoard-extension/issues/360)) ([847982c](https://github.com/Ryuu3rs/storyhoard-extension/commit/847982c3c4aaa3a74ad3c02b6836356f89307c73))


### Bug Fixes

* **account-sync:** keep a click on Open in StoryHoard while the background is busy ([#307](https://github.com/Ryuu3rs/storyhoard-extension/issues/307)) ([39437bc](https://github.com/Ryuu3rs/storyhoard-extension/commit/39437bc702dd853056f911456ed0e4fd446f24fe))
* **android:** open no extra tabs ([#337](https://github.com/Ryuu3rs/storyhoard-extension/issues/337)) ([fa68cd3](https://github.com/Ryuu3rs/storyhoard-extension/commit/fa68cd302bb965dccd128d1f1ccc38a03e805bdc))
* **app:** show an update check that ends while the page is still loading ([#340](https://github.com/Ryuu3rs/storyhoard-extension/issues/340)) ([cd649d9](https://github.com/Ryuu3rs/storyhoard-extension/commit/cd649d90db3d2e53f12d41f611ffd8080bc5020e))
* **background:** keep answering pages when a startup step fails ([#292](https://github.com/Ryuu3rs/storyhoard-extension/issues/292)) ([5314de3](https://github.com/Ryuu3rs/storyhoard-extension/commit/5314de34fc68e3db424b305599b2f0d7441c2925))
* **chapters:** keep a half chapter that was opened before its whole one ([#343](https://github.com/Ryuu3rs/storyhoard-extension/issues/343)) ([aea01a9](https://github.com/Ryuu3rs/storyhoard-extension/commit/aea01a9c87746c8b99de8d2eba7a069bf81ada10))
* **chapters:** keep half chapters whatever the address looks like ([#347](https://github.com/Ryuu3rs/storyhoard-extension/issues/347)) ([3163e2d](https://github.com/Ryuu3rs/storyhoard-extension/commit/3163e2de63f4dafa1aca41c2e6f7a1ee21978410))
* **chapters:** keep one entry per chapter when its address was once misread ([#321](https://github.com/Ryuu3rs/storyhoard-extension/issues/321)) ([bb5f0c5](https://github.com/Ryuu3rs/storyhoard-extension/commit/bb5f0c5905bd83d311c0c6fcd468b76d8eec3c70))
* **chapters:** keep the read mark of a half chapter and list chapters in page files ([#336](https://github.com/Ryuu3rs/storyhoard-extension/issues/336)) ([d5ca5ea](https://github.com/Ryuu3rs/storyhoard-extension/commit/d5ca5eab77adc18a21c6cc4e1b73885daec203e8))
* **chapters:** read a half chapter whose address ends in words ([#323](https://github.com/Ryuu3rs/storyhoard-extension/issues/323)) ([6537c78](https://github.com/Ryuu3rs/storyhoard-extension/commit/6537c7826c7875237bb15b5da6b87cd1670b88ca))
* **chapters:** tell the parts of a titled chapter apart ([#325](https://github.com/Ryuu3rs/storyhoard-extension/issues/325)) ([148c3db](https://github.com/Ryuu3rs/storyhoard-extension/commit/148c3dbea6618450e469e12174140b61c373926e))
* **community:** take a cleared star rating back from the community score ([#356](https://github.com/Ryuu3rs/storyhoard-extension/issues/356)) ([40808ae](https://github.com/Ryuu3rs/storyhoard-extension/commit/40808ae5aa6d6660766a415f07991521df2078d1))
* **covers:** ask a site for covers by the rules of the update check ([#355](https://github.com/Ryuu3rs/storyhoard-extension/issues/355)) ([39ffb98](https://github.com/Ryuu3rs/storyhoard-extension/commit/39ffb98adb5a29965983ca13e47467b5f6a23500))
* join the reviewed fixes before the next release ([#348](https://github.com/Ryuu3rs/storyhoard-extension/issues/348)) ([0c02f1e](https://github.com/Ryuu3rs/storyhoard-extension/commit/0c02f1eb5d8acd349a0175075511d34031d6bd0d))
* **library:** keep reading under the title a series already has ([#327](https://github.com/Ryuu3rs/storyhoard-extension/issues/327)) ([4152cef](https://github.com/Ryuu3rs/storyhoard-extension/commit/4152cefd7d328f039bb9aa516ebdaf69f4ae8b1b))
* **library:** never lower the reading position when a title is marked as caught up ([#322](https://github.com/Ryuu3rs/storyhoard-extension/issues/322)) ([8b022b8](https://github.com/Ryuu3rs/storyhoard-extension/commit/8b022b82874d2f991c5818405c1d99a9495eadb6))
* **library:** replace old wrong covers and read covers from the open page ([#357](https://github.com/Ryuu3rs/storyhoard-extension/issues/357)) ([497262f](https://github.com/Ryuu3rs/storyhoard-extension/commit/497262f04d770caf3df097d8aba36810bcbfbdba))
* **library:** three finds of months of simulated reading ([#351](https://github.com/Ryuu3rs/storyhoard-extension/issues/351)) ([3eb5937](https://github.com/Ryuu3rs/storyhoard-extension/commit/3eb593741e6057cf7963c0327c65cf5345dc9a86))
* **on-page:** record a chapter that was already open in another tab ([#309](https://github.com/Ryuu3rs/storyhoard-extension/issues/309)) ([eef7362](https://github.com/Ryuu3rs/storyhoard-extension/commit/eef73626f82daddbbeafcfec19960f861898841b))
* **on-page:** remove a site-wide placeholder only when its reading is already kept elsewhere ([#296](https://github.com/Ryuu3rs/storyhoard-extension/issues/296)) ([f56b58d](https://github.com/Ryuu3rs/storyhoard-extension/commit/f56b58d6baffb360be83673eb60a1f91f7f34933))
* **panel:** keep the button in sight on phones, and let the popup know the title ([#354](https://github.com/Ryuu3rs/storyhoard-extension/issues/354)) ([be6c084](https://github.com/Ryuu3rs/storyhoard-extension/commit/be6c084b94a62c76348ef27f00c1bc2e6ef9e57c))
* **popup:** offer Add to library on both the www and bare address of a page ([#301](https://github.com/Ryuu3rs/storyhoard-extension/issues/301)) ([7dd36a7](https://github.com/Ryuu3rs/storyhoard-extension/commit/7dd36a79cf2cfb3183eb540fb3fa3ccd9f4f7d2a))
* **runtime:** show a readable message when a request is refused ([#291](https://github.com/Ryuu3rs/storyhoard-extension/issues/291)) ([80ca03b](https://github.com/Ryuu3rs/storyhoard-extension/commit/80ca03b5629a77152dd5390212c69e4eefde2702))
* **settings:** move the focus to the community question when it appears late ([#339](https://github.com/Ryuu3rs/storyhoard-extension/issues/339)) ([4dd13d6](https://github.com/Ryuu3rs/storyhoard-extension/commit/4dd13d64c9cb5471a6b11e094702984c8e43886a))
* **sources:** keep checking for new chapters when a list check overlaps another change ([#302](https://github.com/Ryuu3rs/storyhoard-extension/issues/302)) ([436cd1e](https://github.com/Ryuu3rs/storyhoard-extension/commit/436cd1e9728f0c7000c107d01d9257f610856958))
* **sources:** keep numbered chapter titles and news posts out of reading progress ([#303](https://github.com/Ryuu3rs/storyhoard-extension/issues/303)) ([df03eb5](https://github.com/Ryuu3rs/storyhoard-extension/commit/df03eb58c2e404498f41c460ad0848daf869dbb5))
* **sources:** keep one source per site across its www and bare addresses ([#298](https://github.com/Ryuu3rs/storyhoard-extension/issues/298)) ([dfd2d52](https://github.com/Ryuu3rs/storyhoard-extension/commit/dfd2d52a52ff2935beca7fb08d4bd6713a734c7e))
* **sources:** keep one title when a source is turned on from the Library ([#310](https://github.com/Ryuu3rs/storyhoard-extension/issues/310)) ([1044aee](https://github.com/Ryuu3rs/storyhoard-extension/commit/1044aee08db2dea0587c818b98475b6678d1b1bc))
* **sources:** keep site access when a site is turned back on ([#305](https://github.com/Ryuu3rs/storyhoard-extension/issues/305)) ([61c4621](https://github.com/Ryuu3rs/storyhoard-extension/commit/61c46214609ad0bd834eb06ac205dbf040b13779))
* **sources:** learn chapter addresses only from real chapter pages ([#297](https://github.com/Ryuu3rs/storyhoard-extension/issues/297)) ([d4f8601](https://github.com/Ryuu3rs/storyhoard-extension/commit/d4f8601e21d8a315ca2f6f109169cd177c190ef0))
* **sources:** name the titles a stopped-listing warning is about ([#288](https://github.com/Ryuu3rs/storyhoard-extension/issues/288)) ([076503b](https://github.com/Ryuu3rs/storyhoard-extension/commit/076503b573b1479a5b613bdf6ba39097f85907b3))
* **sources:** read chapters in .html files and in parts, and never a page number ([#319](https://github.com/Ryuu3rs/storyhoard-extension/issues/319)) ([8785a5f](https://github.com/Ryuu3rs/storyhoard-extension/commit/8785a5f0eddb5b47d213072761c8e867bbc764b1))
* **sources:** recognise chapter pages of a site turned on from synced titles ([#294](https://github.com/Ryuu3rs/storyhoard-extension/issues/294)) ([126e49a](https://github.com/Ryuu3rs/storyhoard-extension/commit/126e49a927cfa2d39960fe2c8dc5f4df9dad6f4a))
* **sources:** recognise every form of a chapter address ([#328](https://github.com/Ryuu3rs/storyhoard-extension/issues/328)) ([d661d98](https://github.com/Ryuu3rs/storyhoard-extension/commit/d661d985bac654afba9d39372c2cf8af629edf4a))
* **sources:** turn a site on from a chapter address that ends in its first page ([#318](https://github.com/Ryuu3rs/storyhoard-extension/issues/318)) ([6aa6d4a](https://github.com/Ryuu3rs/storyhoard-extension/commit/6aa6d4ac6252c11eb77ad5c0615a4455a97ae36c))
* **sources:** turning off Detect on all sites keeps access to your sources ([#311](https://github.com/Ryuu3rs/storyhoard-extension/issues/311)) ([1f36c32](https://github.com/Ryuu3rs/storyhoard-extension/commit/1f36c329605cb36b23eafd970b724475b633743a))
* **sync:** keep a tag that was never sent beside another device's ([#361](https://github.com/Ryuu3rs/storyhoard-extension/issues/361)) ([2919d17](https://github.com/Ryuu3rs/storyhoard-extension/commit/2919d1741eef0a46443e2bcd7add31e613e31fff))
* **sync:** keep the reading position when a second device opens an early chapter ([#330](https://github.com/Ryuu3rs/storyhoard-extension/issues/330)) ([7bdc718](https://github.com/Ryuu3rs/storyhoard-extension/commit/7bdc7186cd8d85b5be53a334d1a4da689a5db0ea))
* the finds of the last bug hunt ([#350](https://github.com/Ryuu3rs/storyhoard-extension/issues/350)) ([8bffb6d](https://github.com/Ryuu3rs/storyhoard-extension/commit/8bffb6d18d4d46f48c771b784a0432f26db75386))
* **titles:** ignore a site's padded share title when the page heading names the series ([#290](https://github.com/Ryuu3rs/storyhoard-extension/issues/290)) ([8d93dad](https://github.com/Ryuu3rs/storyhoard-extension/commit/8d93dadce6ee524d101064b7b3c93cb8ca625471))
* **titles:** keep Online and Read in names that really have them ([#316](https://github.com/Ryuu3rs/storyhoard-extension/issues/316)) ([6c7f575](https://github.com/Ryuu3rs/storyhoard-extension/commit/6c7f575c3d08ffb60919fd7ef1dc78d539851e60))
* **titles:** keep real words of a series name the heading or address spells ([#295](https://github.com/Ryuu3rs/storyhoard-extension/issues/295)) ([ede5e7d](https://github.com/Ryuu3rs/storyhoard-extension/commit/ede5e7d92441f9b072068af61e3b9699c4d177ae))
* **ui:** load a page by itself once a late background is there ([#341](https://github.com/Ryuu3rs/storyhoard-extension/issues/341)) ([d74ced5](https://github.com/Ryuu3rs/storyhoard-extension/commit/d74ced57de7a49d289c0c8d61f7bda25a764c2a6))
* **ui:** say the background is down instead of showing an empty library ([#293](https://github.com/Ryuu3rs/storyhoard-extension/issues/293)) ([de65a4f](https://github.com/Ryuu3rs/storyhoard-extension/commit/de65a4f40dabb448099208fdd518423fa7de5cbf))
* **ui:** say what happened when the background stops, and make Try again work ([#338](https://github.com/Ryuu3rs/storyhoard-extension/issues/338)) ([c3fd497](https://github.com/Ryuu3rs/storyhoard-extension/commit/c3fd4971f6009bf8fd92bad9c824849772ccaeab))
* **ui:** show the whole library again after a failed read ([#304](https://github.com/Ryuu3rs/storyhoard-extension/issues/304)) ([cc4cec9](https://github.com/Ryuu3rs/storyhoard-extension/commit/cc4cec9e91d492a51f7a38012d678ba65f9b9cd8))
* **updates:** ask the site for a fresh page on every check ([#334](https://github.com/Ryuu3rs/storyhoard-extension/issues/334)) ([5251490](https://github.com/Ryuu3rs/storyhoard-extension/commit/52514906769537835b0de4ab9debd9bc5fca0c89))
* **updates:** check titles stored on the other address of their site ([#329](https://github.com/Ryuu3rs/storyhoard-extension/issues/329)) ([a49cea6](https://github.com/Ryuu3rs/storyhoard-extension/commit/a49cea67967329c5fe6ab7a1ad7b230c434ea4f7))
* **updates:** keep one entry per chapter after the first check of an updated library ([#324](https://github.com/Ryuu3rs/storyhoard-extension/issues/324)) ([616c182](https://github.com/Ryuu3rs/storyhoard-extension/commit/616c182d347130110a0e64d24659e0f85f9afcb5))
* **updates:** keep read marks and single entries when a chapter list is refreshed ([#326](https://github.com/Ryuu3rs/storyhoard-extension/issues/326)) ([cd2d5a9](https://github.com/Ryuu3rs/storyhoard-extension/commit/cd2d5a91430bd9d9d1722e1db76ff2c9087aeb3c))
* **updates:** name and count the titles a site stopped ([#342](https://github.com/Ryuu3rs/storyhoard-extension/issues/342)) ([5a6df73](https://github.com/Ryuu3rs/storyhoard-extension/commit/5a6df7370f230251f682768af5241072aa2b3acf))
* **updates:** stop at a rate limit and retry only the titles that failed ([#333](https://github.com/Ryuu3rs/storyhoard-extension/issues/333)) ([df4b5a0](https://github.com/Ryuu3rs/storyhoard-extension/commit/df4b5a0a9bbe67c4e796868413b2a807d64f6b18))


### Performance Improvements

* **account-sync:** list the open tabs once for all removals that arrive together ([#313](https://github.com/Ryuu3rs/storyhoard-extension/issues/313)) ([78c1528](https://github.com/Ryuu3rs/storyhoard-extension/commit/78c15282cdd7dd9980cbf98846812babf5061088))
* **background:** ship nothing in the background file that nobody calls ([#344](https://github.com/Ryuu3rs/storyhoard-extension/issues/344)) ([624509c](https://github.com/Ryuu3rs/storyhoard-extension/commit/624509ce14fd16ca33116ed71f1e833442e6cc9e))
* **build:** leave unused code out of the shipped files ([#331](https://github.com/Ryuu3rs/storyhoard-extension/issues/331)) ([3e4ae9c](https://github.com/Ryuu3rs/storyhoard-extension/commit/3e4ae9c241db5aca21e86fed6089ce35ee91a065))

## [0.35.3](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.35.2...v0.35.3) (2026-12-17)


### Bug Fixes

* **background:** start on Firefox for Android, which rejects a tab update filter ([#287](https://github.com/Ryuu3rs/storyhoard-extension/issues/287)) ([4013e1c](https://github.com/Ryuu3rs/storyhoard-extension/commit/4013e1c4cdfe3fb1f43b7a189a1fba2aa12e83ef))
* **sources:** stop labelling a fan-translation site as official ([#285](https://github.com/Ryuu3rs/storyhoard-extension/issues/285)) ([fa84289](https://github.com/Ryuu3rs/storyhoard-extension/commit/fa84289f9cc76fbd9df73f0ee982d9d95a63ba99))

## [0.35.2](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.35.1...v0.35.2) (2026-12-15)


### Features

* **library:** split the filter sheet into tabs ([#271](https://github.com/Ryuu3rs/storyhoard-extension/issues/271)) ([1d2c2b7](https://github.com/Ryuu3rs/storyhoard-extension/commit/1d2c2b7bfde109d0086a9936f89528299dc2a894))
* **library:** turn offline chapter downloads off for now ([#283](https://github.com/Ryuu3rs/storyhoard-extension/issues/283)) ([fc6d57a](https://github.com/Ryuu3rs/storyhoard-extension/commit/fc6d57a507cd05f7746f2522e5b5f4c11dba225f))
* **sync:** sync the read chapter's link, guard account changes ([#241](https://github.com/Ryuu3rs/storyhoard-extension/issues/241)) ([5ec4cea](https://github.com/Ryuu3rs/storyhoard-extension/commit/5ec4cea1520a447e35832da37be15dd381b3b71e))


### Bug Fixes

* **app:** show the right state on the library, activity and popup screens ([#281](https://github.com/Ryuu3rs/storyhoard-extension/issues/281)) ([dca387e](https://github.com/Ryuu3rs/storyhoard-extension/commit/dca387ec54028307270144f7ee91ac2854d0ad06))
* **covers:** look for missing covers again and keep good ones ([#280](https://github.com/Ryuu3rs/storyhoard-extension/issues/280)) ([226d0aa](https://github.com/Ryuu3rs/storyhoard-extension/commit/226d0aaa1cd4cb3a1de1334078e89332e4442f8f))
* **data:** name downloaded backups and logs after StoryHoard ([#270](https://github.com/Ryuu3rs/storyhoard-extension/issues/270)) ([64e8f13](https://github.com/Ryuu3rs/storyhoard-extension/commit/64e8f13293343f6a1f1fe4d9b5ac196ee1d0e273))
* **discover:** offer the title's name to copy where the browser has no search ([#240](https://github.com/Ryuu3rs/storyhoard-extension/issues/240)) ([06d5506](https://github.com/Ryuu3rs/storyhoard-extension/commit/06d55066136e9012880909bd90f32cd68b782f5c))
* **library:** add a pasted chapter link as an explicit add, asking only for its site ([#239](https://github.com/Ryuu3rs/storyhoard-extension/issues/239)) ([ae0e822](https://github.com/Ryuu3rs/storyhoard-extension/commit/ae0e822e305fccebffafa0d773198c102f753878))
* **library:** keep a title on the site it was moved to ([#277](https://github.com/Ryuu3rs/storyhoard-extension/issues/277)) ([c15071e](https://github.com/Ryuu3rs/storyhoard-extension/commit/c15071ec29a8b71505a1d288c9bbdecc59168bff))
* **library:** keep two series from one site as two titles ([#278](https://github.com/Ryuu3rs/storyhoard-extension/issues/278)) ([34bf4b8](https://github.com/Ryuu3rs/storyhoard-extension/commit/34bf4b830fbf1ee1a9a3153dc21020dd5d3d891e))
* **library:** keep typed notes and keyboard focus on the title page ([#275](https://github.com/Ryuu3rs/storyhoard-extension/issues/275)) ([53ecd13](https://github.com/Ryuu3rs/storyhoard-extension/commit/53ecd132a65d589979cde32417c339c4431df8da))
* **library:** open the source search from the title drawer buttons ([#268](https://github.com/Ryuu3rs/storyhoard-extension/issues/268)) ([9141acd](https://github.com/Ryuu3rs/storyhoard-extension/commit/9141acdd5cabb5be134ce1a6c4e3bb764508d563))
* **library:** open titles from weeb.ltd on their own page at once ([#273](https://github.com/Ryuu3rs/storyhoard-extension/issues/273)) ([a1bdc17](https://github.com/Ryuu3rs/storyhoard-extension/commit/a1bdc17fbf492680a33b08650c8e66db45898571))
* **metadata:** match AniList only on the title's own name, never a fuzzy top hit ([#235](https://github.com/Ryuu3rs/storyhoard-extension/issues/235)) ([4864aa3](https://github.com/Ryuu3rs/storyhoard-extension/commit/4864aa3d4cce845af5054b2b7283ffe589333e50))
* **panel:** say Not in library only when it is true, and add from the toolbar ([#238](https://github.com/Ryuu3rs/storyhoard-extension/issues/238)) ([c9e3389](https://github.com/Ryuu3rs/storyhoard-extension/commit/c9e33894159dca6f4b74158fe2a90ff46d384793))
* **search:** say what was searched and show titles listed under other names ([#272](https://github.com/Ryuu3rs/storyhoard-extension/issues/272)) ([bdb082f](https://github.com/Ryuu3rs/storyhoard-extension/commit/bdb082fb8b2e8d69d3589fcfee34efb1c79ab664))
* **sources:** keep the old source when another one is made main ([#237](https://github.com/Ryuu3rs/storyhoard-extension/issues/237)) ([2f82af4](https://github.com/Ryuu3rs/storyhoard-extension/commit/2f82af4073da086e8173bf653700cad18d8d9c36))
* **sync:** close the removal, merge and same-moment write gaps from the sync bug hunt ([#245](https://github.com/Ryuu3rs/storyhoard-extension/issues/245)) ([3828ea1](https://github.com/Ryuu3rs/storyhoard-extension/commit/3828ea174c2f931069de510445ca756f6006b4d8))
* **sync:** keep a title merged onto an id another device removed ([#257](https://github.com/Ryuu3rs/storyhoard-extension/issues/257)) ([9fc7e35](https://github.com/Ryuu3rs/storyhoard-extension/commit/9fc7e35abea32db3d4a26ef3a9750c7a835ad6b8))
* **sync:** keep later edits when a removal loses to a newer copy ([#282](https://github.com/Ryuu3rs/storyhoard-extension/issues/282)) ([e654e9d](https://github.com/Ryuu3rs/storyhoard-extension/commit/e654e9de63a76531c310b4b691a9cfbe66b0c957))
* **sync:** keep ratings and notes when a title is added before it is pulled ([#274](https://github.com/Ryuu3rs/storyhoard-extension/issues/274)) ([92c86c1](https://github.com/Ryuu3rs/storyhoard-extension/commit/92c86c12785ef42d61524ac5307db173f67370c2))
* **sync:** keep titles a restore or import brings back ([#276](https://github.com/Ryuu3rs/storyhoard-extension/issues/276)) ([acc8a91](https://github.com/Ryuu3rs/storyhoard-extension/commit/acc8a91face7c46a5e81f1a7df113487daeb4ea3))


### Performance Improvements

* **app:** hold library rows raw, load covers lazily and count statuses in one pass ([#250](https://github.com/Ryuu3rs/storyhoard-extension/issues/250)) ([ff3bb0d](https://github.com/Ryuu3rs/storyhoard-extension/commit/ff3bb0d36f569ce969aeee9e943e481cbc57159c))
* **app:** refresh less and lighter, and skip refreshes while hidden ([#243](https://github.com/Ryuu3rs/storyhoard-extension/issues/243)) ([6054849](https://github.com/Ryuu3rs/storyhoard-extension/commit/60548498f035bb8b3aca781f3571ef732cf57745))
* **background:** do less work each time the service worker wakes ([#246](https://github.com/Ryuu3rs/storyhoard-extension/issues/246)) ([9e5ddd5](https://github.com/Ryuu3rs/storyhoard-extension/commit/9e5ddd528e785e20723c9ba9d2a1539b6e5fc55b))
* **core:** keep library, stats, labels and popup views current from change events ([#261](https://github.com/Ryuu3rs/storyhoard-extension/issues/261)) ([2bd98f1](https://github.com/Ryuu3rs/storyhoard-extension/commit/2bd98f1be8def3f2737c754b7918b235c08097aa))
* **import:** read short varints without BigInt and reuse the preview parse ([#249](https://github.com/Ryuu3rs/storyhoard-extension/issues/249)) ([4fb395b](https://github.com/Ryuu3rs/storyhoard-extension/commit/4fb395b6a5d7e9e536e270ba755f1fa0450f6031))
* **panel:** do less work on reader pages while the panel shows ([#247](https://github.com/Ryuu3rs/storyhoard-extension/issues/247)) ([a1b745c](https://github.com/Ryuu3rs/storyhoard-extension/commit/a1b745cb52ba41f6a9a53da6206dffb74efcedd2))
* **popup:** draw the first 40 titles and load covers through one loader ([#244](https://github.com/Ryuu3rs/storyhoard-extension/issues/244)) ([e4815ec](https://github.com/Ryuu3rs/storyhoard-extension/commit/e4815ec7d5512deb1e9295bd88b8af0c97b999c8))
* **storage:** lighter backups, cover and response caches, and update-run writes ([#252](https://github.com/Ryuu3rs/storyhoard-extension/issues/252)) ([68873f7](https://github.com/Ryuu3rs/storyhoard-extension/commit/68873f7bcc4659382437ff3d4762cd6758691cc1))
* **tooling:** add bundle budgets to the gate and a 1000-title perf harness ([#248](https://github.com/Ryuu3rs/storyhoard-extension/issues/248)) ([003d196](https://github.com/Ryuu3rs/storyhoard-extension/commit/003d1960d855eeaa93f60bc511792bb10e653308))

## [0.35.1](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.35.0...v0.35.1) (2026-12-03)


### Features

* **library:** ask for the access your library needs from the library page ([c83f5aa](https://github.com/Ryuu3rs/storyhoard-extension/commit/c83f5aaee6ed81ecbaa0a5f8b587fdd94d566afd))
* **updates:** notice when a chapter list stops updating and repair it on the next visit ([febd9ac](https://github.com/Ryuu3rs/storyhoard-extension/commit/febd9acf82a0a5f136d75a8ffc094601e9755608))


### Bug Fixes

* **panel:** make the minimise button bigger and easier to see ([#230](https://github.com/Ryuu3rs/storyhoard-extension/issues/230)) ([3c5bdd4](https://github.com/Ryuu3rs/storyhoard-extension/commit/3c5bdd4262ba4070773f3f109f55f8effbbc413b))
* **popup:** close the popup on desktop Firefox so the access prompt is visible ([#227](https://github.com/Ryuu3rs/storyhoard-extension/issues/227)) ([14cecfe](https://github.com/Ryuu3rs/storyhoard-extension/commit/14cecfed157676f2ada6032f602eb437323bedae))
* **sources:** name a detected title from its CJK page name when the slug is romanized ([#198](https://github.com/Ryuu3rs/storyhoard-extension/issues/198)) ([b2c1d26](https://github.com/Ryuu3rs/storyhoard-extension/commit/b2c1d262585a97756f93d89d11fa0497a898ef77))
* **sync:** keep a title's newer notes and rating when an old copy syncs in ([#232](https://github.com/Ryuu3rs/storyhoard-extension/issues/232)) ([343fc1a](https://github.com/Ryuu3rs/storyhoard-extension/commit/343fc1ac96b1c94c9c4bc9e42a045d97f25b84e7))
* **sync:** let the later copy win when a pulled title folds into the one here ([#234](https://github.com/Ryuu3rs/storyhoard-extension/issues/234)) ([447f6c8](https://github.com/Ryuu3rs/storyhoard-extension/commit/447f6c8766640223def695005f6bca38826f2863))
* **sync:** stop a synced title from showing up twice ([0abe02d](https://github.com/Ryuu3rs/storyhoard-extension/commit/0abe02de83e308d9fc617ef3cd1dc541ff106fbc))
* three bugs found reviewing the access, sync and popup changes ([#231](https://github.com/Ryuu3rs/storyhoard-extension/issues/231)) ([fda2098](https://github.com/Ryuu3rs/storyhoard-extension/commit/fda2098b93e096bafb0e8a9a714a4ee8c04a9f45))

## [0.35.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.34.0...v0.35.0) (2026-12-01)


### Features

* **app:** move update fixes and relinking into Sources pages ([#214](https://github.com/Ryuu3rs/storyhoard-extension/issues/214)) ([f9d3e96](https://github.com/Ryuu3rs/storyhoard-extension/commit/f9d3e960ac958e6d3dc3ea7097939f7869c235cd))
* **app:** rebuild the Data page as a library safety dashboard ([#221](https://github.com/Ryuu3rs/storyhoard-extension/issues/221)) ([3ec0dd8](https://github.com/Ryuu3rs/storyhoard-extension/commit/3ec0dd80d33abf01294d68a35a29cffa5f3cea93))
* **firefox:** offer one click to finish an update Firefox is holding ([#206](https://github.com/Ryuu3rs/storyhoard-extension/issues/206)) ([4d5402a](https://github.com/Ryuu3rs/storyhoard-extension/commit/4d5402a8aa208d9f8dbd5e319045b0724eae74a8))
* **import:** preview what a reader import changes, raise progress on matches, undo it, and read old tachiyomi backups ([#218](https://github.com/Ryuu3rs/storyhoard-extension/issues/218)) ([b15d98a](https://github.com/Ryuu3rs/storyhoard-extension/commit/b15d98aa6c1124751ad47fcfe5fe3e2a0a7e4a5a))
* **library:** one calm toolbar with status tabs and a filter sheet ([#220](https://github.com/Ryuu3rs/storyhoard-extension/issues/220)) ([8ae7ea4](https://github.com/Ryuu3rs/storyhoard-extension/commit/8ae7ea423ae51d33696982164eed4699256c264e))
* **popup:** one-click setup for automatic tracking ([#212](https://github.com/Ryuu3rs/storyhoard-extension/issues/212)) ([36655e2](https://github.com/Ryuu3rs/storyhoard-extension/commit/36655e2f8babd749fbd1f4fdb86d678749fa2054))
* **sources:** check for new chapters on sites whose chapter addresses name no series ([#217](https://github.com/Ryuu3rs/storyhoard-extension/issues/217)) ([cdad4b5](https://github.com/Ryuu3rs/storyhoard-extension/commit/cdad4b58fe763c7bdab13b88a6699a2815b3c893))
* **sources:** show each source's address and check every source ([#204](https://github.com/Ryuu3rs/storyhoard-extension/issues/204)) ([1cbbe89](https://github.com/Ryuu3rs/storyhoard-extension/commit/1cbbe89b3bb4d095bfe8f7f09e75ff2cd02da3e0))
* **sync:** merge edits from your devices field by field instead of overwriting ([#219](https://github.com/Ryuu3rs/storyhoard-extension/issues/219)) ([723fde6](https://github.com/Ryuu3rs/storyhoard-extension/commit/723fde66b438d90211c13ec6329d10e56c3e42f7))
* **tests:** add a tracking accuracy sweep over the reported bug classes ([#216](https://github.com/Ryuu3rs/storyhoard-extension/issues/216)) ([68a2af8](https://github.com/Ryuu3rs/storyhoard-extension/commit/68a2af8a5882b05f01b26e9f542d53bcfd31a0e2))


### Bug Fixes

* **app:** keep the Discover name when tracking, and line up Continue buttons ([#209](https://github.com/Ryuu3rs/storyhoard-extension/issues/209)) ([a7dd668](https://github.com/Ryuu3rs/storyhoard-extension/commit/a7dd66823a48c71eed71eefe3af1f293ab381a2d))
* **library:** keep a moved series on its tracked title and merge a second copy back ([#203](https://github.com/Ryuu3rs/storyhoard-extension/issues/203)) ([bb4b2c3](https://github.com/Ryuu3rs/storyhoard-extension/commit/bb4b2c3e226f749324390324ac57e7285b878cfb))
* **library:** keep different series apart and make Merge into keep every read mark ([#207](https://github.com/Ryuu3rs/storyhoard-extension/issues/207)) ([668b753](https://github.com/Ryuu3rs/storyhoard-extension/commit/668b753fbec15774a617207a424fb2b11b487a89))
* **panel:** point to the site's long-strip mode on a page-at-a-time reader ([#210](https://github.com/Ryuu3rs/storyhoard-extension/issues/210)) ([e040034](https://github.com/Ryuu3rs/storyhoard-extension/commit/e04003405785e0fb9352e8fc39069e5340f0fe86))
* **sources:** keep a series under its own name, not the site's title suffix ([#213](https://github.com/Ryuu3rs/storyhoard-extension/issues/213)) ([7869fd9](https://github.com/Ryuu3rs/storyhoard-extension/commit/7869fd9b02e44964f54ca3c2f65b2ac897e3c244))
* **tracking:** find the series of a chapter whose address names none ([#208](https://github.com/Ryuu3rs/storyhoard-extension/issues/208)) ([5b411c0](https://github.com/Ryuu3rs/storyhoard-extension/commit/5b411c0b85045a042e6cad360f5360cdfb7f8eb4))
* **updates:** source health phase 0 ([#215](https://github.com/Ryuu3rs/storyhoard-extension/issues/215)) ([ab9fc12](https://github.com/Ryuu3rs/storyhoard-extension/commit/ab9fc12214dea28596c3f0d41a44b41518dcac6b))

## [0.34.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.33.2...v0.34.0) (2026-11-27)


### Features

* **activity:** continue shelf first, and problem rows you can close ([#190](https://github.com/Ryuu3rs/storyhoard-extension/issues/190)) ([4f082c8](https://github.com/Ryuu3rs/storyhoard-extension/commit/4f082c8c4f17f5c3da9b4d8723a4346cc34e6dab))
* **community:** account erasure, data export and minor flag for linked accounts ([#199](https://github.com/Ryuu3rs/storyhoard-extension/issues/199)) ([c69c947](https://github.com/Ryuu3rs/storyhoard-extension/commit/c69c947adeb2b4247cb69885cc09affa299f3463))
* **sources:** offer to track more of your titles on one of your sources ([#196](https://github.com/Ryuu3rs/storyhoard-extension/issues/196)) ([9742bfe](https://github.com/Ryuu3rs/storyhoard-extension/commit/9742bfe5e1c25b02007ab086f7a0cedff0eb137e))


### Bug Fixes

* **detection:** number chapters from Chinese, Japanese and Korean labels ([#195](https://github.com/Ryuu3rs/storyhoard-extension/issues/195)) ([7b9919e](https://github.com/Ryuu3rs/storyhoard-extension/commit/7b9919ed75bb772a06dc1d4a5d7551c6d85376c2))
* keep reading progress and chapter numbers right, and make finding titles on a source recover ([#201](https://github.com/Ryuu3rs/storyhoard-extension/issues/201)) ([c86d753](https://github.com/Ryuu3rs/storyhoard-extension/commit/c86d753296ed7fce2a9bfb751d2b424c8530880d))
* **progress:** stop reading internal chapter ids as chapter numbers ([#189](https://github.com/Ryuu3rs/storyhoard-extension/issues/189)) ([55a99e9](https://github.com/Ryuu3rs/storyhoard-extension/commit/55a99e994f924043c8c8ba4e966d3581ba9ec476))
* **search:** show eight sites to search a title on, the rest behind a toggle ([#197](https://github.com/Ryuu3rs/storyhoard-extension/issues/197)) ([0d88e53](https://github.com/Ryuu3rs/storyhoard-extension/commit/0d88e531f90236950ec96a1b702317cf9aaa11e3))
* **sources:** show how each source is searched and keep its row current ([#192](https://github.com/Ryuu3rs/storyhoard-extension/issues/192)) ([9f4df8b](https://github.com/Ryuu3rs/storyhoard-extension/commit/9f4df8bc157c62cc64e6d935a48b0a632736d7d6))
* **sources:** stop empty source rows lingering on the Sources page ([#193](https://github.com/Ryuu3rs/storyhoard-extension/issues/193)) ([04a1ec3](https://github.com/Ryuu3rs/storyhoard-extension/commit/04a1ec351ba8893a9cffd35cd38d3218e76d74b2))

## [0.33.2](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.33.1...v0.33.2) (2026-11-26)


### Bug Fixes

* **firefox:** list the extension for Firefox for Android so it gets store updates ([#187](https://github.com/Ryuu3rs/storyhoard-extension/issues/187)) ([8029f80](https://github.com/Ryuu3rs/storyhoard-extension/commit/8029f80050b37ecd4f21ffc9dc9ba862942a3f3f))

## [0.33.1](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.33.0...v0.33.1) (2026-11-26)


### Bug Fixes

* **progress:** read chapters past volume labels and open the next unread chapter ([#185](https://github.com/Ryuu3rs/storyhoard-extension/issues/185)) ([bf52851](https://github.com/Ryuu3rs/storyhoard-extension/commit/bf52851f9d8e8d61cb67a3eae8409796acabefce))

## [0.33.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.32.2...v0.33.0) (2026-11-25)


### ⚠ BREAKING CHANGES

* **sources:** ship only the official sources; users turn their sites back on ([#160](https://github.com/Ryuu3rs/storyhoard-extension/issues/160))

### Features

* 0.33.0 hunt-3 fixes, collapsible sidebar, Discover rails and web search ([#167](https://github.com/Ryuu3rs/storyhoard-extension/issues/167)) ([a178f83](https://github.com/Ryuu3rs/storyhoard-extension/commit/a178f83e1bf25d30ce168b696f880561d6e71e0c))
* **activity:** one fix-it page for update problems with a button per group ([#159](https://github.com/Ryuu3rs/storyhoard-extension/issues/159)) ([a9fccaf](https://github.com/Ryuu3rs/storyhoard-extension/commit/a9fccaf7dbf27145153d0cfe2f3c62f2793e8989))
* **covers:** loading ring on cover tiles and a weeb.ltd cover lookup ([#164](https://github.com/Ryuu3rs/storyhoard-extension/issues/164)) ([4b44fb7](https://github.com/Ryuu3rs/storyhoard-extension/commit/4b44fb72c024b0a574db419f385843e608d84bca))
* **library:** mark a title read up to its latest chapter from its details ([#156](https://github.com/Ryuu3rs/storyhoard-extension/issues/156)) ([e5ff473](https://github.com/Ryuu3rs/storyhoard-extension/commit/e5ff4734e75d4e74f1eb34f4ae68021e9cc37c3d))
* **library:** two-pane title options dialog ([#176](https://github.com/Ryuu3rs/storyhoard-extension/issues/176)) ([9c48e9a](https://github.com/Ryuu3rs/storyhoard-extension/commit/9c48e9ab671d634fb52437b36b1e702202af0521))
* **search:** compare how far each of your sites has got with a title ([#158](https://github.com/Ryuu3rs/storyhoard-extension/issues/158)) ([e465b34](https://github.com/Ryuu3rs/storyhoard-extension/commit/e465b3479a778cf023b17ac0cf4b527ac51bc023))
* **sources:** leave the site adapters out of the shipped build ([#161](https://github.com/Ryuu3rs/storyhoard-extension/issues/161)) ([1cff47f](https://github.com/Ryuu3rs/storyhoard-extension/commit/1cff47f7f36dcccb95798ab1bb73f0b61a608c99))
* **sources:** neutral source list with your own order, names and update schedule ([#153](https://github.com/Ryuu3rs/storyhoard-extension/issues/153)) ([5d0cccc](https://github.com/Ryuu3rs/storyhoard-extension/commit/5d0cccc0780a6ebd1bdf252a86756f9bf7af817a))
* **sources:** ship only the official sources; users turn their sites back on ([#160](https://github.com/Ryuu3rs/storyhoard-extension/issues/160)) ([0f3741f](https://github.com/Ryuu3rs/storyhoard-extension/commit/0f3741f6383745c0da5b1eb7fa9cd839668fa10c))


### Bug Fixes

* **analytics:** send rows the old second watermark held back exactly once ([#180](https://github.com/Ryuu3rs/storyhoard-extension/issues/180)) ([3997659](https://github.com/Ryuu3rs/storyhoard-extension/commit/3997659869fc6630556e88b726da7b53a6152545))
* audit 6 security, privacy, ui and docs round ([#171](https://github.com/Ryuu3rs/storyhoard-extension/issues/171)) ([71e1334](https://github.com/Ryuu3rs/storyhoard-extension/commit/71e13341c1955496a50468ff4433ba6366821ed1))
* **covers:** load official-source covers through the site's cover proxy ([#174](https://github.com/Ryuu3rs/storyhoard-extension/issues/174)) ([0076d13](https://github.com/Ryuu3rs/storyhoard-extension/commit/0076d135e6a30ed46a5a05bba1d0701e0d03d7b1))
* **covers:** never keep an animated image as a cover ([#163](https://github.com/Ryuu3rs/storyhoard-extension/issues/163)) ([40cb8d2](https://github.com/Ryuu3rs/storyhoard-extension/commit/40cb8d283535f881134c83e78d52ebf65e133bb9))
* **covers:** replace a site's placeholder image saved as a cover ([#155](https://github.com/Ryuu3rs/storyhoard-extension/issues/155)) ([7eea0c0](https://github.com/Ryuu3rs/storyhoard-extension/commit/7eea0c09e29f0c16e0624858d6965f0744e59f3a))
* **discover:** lead with weeb.ltd rails when a library has no picks yet ([#179](https://github.com/Ryuu3rs/storyhoard-extension/issues/179)) ([306416c](https://github.com/Ryuu3rs/storyhoard-extension/commit/306416c4e990fe18fecbe3d63fcaaab7cb606a95))
* fifth pre-release round ([#169](https://github.com/Ryuu3rs/storyhoard-extension/issues/169)) ([4eb0848](https://github.com/Ryuu3rs/storyhoard-extension/commit/4eb0848c9ad3fcf6ad471e2f95d71c34bb73afad))
* fourth pre-release round and one-line usage stats ([#168](https://github.com/Ryuu3rs/storyhoard-extension/issues/168)) ([a96e7da](https://github.com/Ryuu3rs/storyhoard-extension/commit/a96e7da48a6478d4afdc843a9e5e270958601e63))
* **panel:** show the mark and next result, and let an opened chapter raise the latest ([#182](https://github.com/Ryuu3rs/storyhoard-extension/issues/182)) ([a2949f3](https://github.com/Ryuu3rs/storyhoard-extension/commit/a2949f39a1b30ee45b846ded389015d8091cf139))
* pre-release bug hunt fixes, privacy wording, and owned titles in Discover ([#165](https://github.com/Ryuu3rs/storyhoard-extension/issues/165)) ([d50a1f0](https://github.com/Ryuu3rs/storyhoard-extension/commit/d50a1f05cb6c7f5aa730dd0096af366db4173501))
* **progress:** read the chapter number when a title's name starts with one ([#154](https://github.com/Ryuu3rs/storyhoard-extension/issues/154)) ([2953906](https://github.com/Ryuu3rs/storyhoard-extension/commit/2953906975d091674a7f282ab7ecaced00377184))
* second pre-release hunt, sync hardening, hostile page fixes and a store-clean build ([#166](https://github.com/Ryuu3rs/storyhoard-extension/issues/166)) ([ef40814](https://github.com/Ryuu3rs/storyhoard-extension/commit/ef40814c6d0361a330c828fd665a71d23f658cfd))
* **sources:** let the store build upgrade a stored recognition-only seed ([#181](https://github.com/Ryuu3rs/storyhoard-extension/issues/181)) ([b91f44a](https://github.com/Ryuu3rs/storyhoard-extension/commit/b91f44ab7138fdfb381838ffe91e02cb20a53a65))
* **sources:** name captured titles from the page and pin the Firefox toolbar button ([#177](https://github.com/Ryuu3rs/storyhoard-extension/issues/177)) ([86ff8c8](https://github.com/Ryuu3rs/storyhoard-extension/commit/86ff8c8d58ac370225e1a0002ec0afb65d0cbeb8))
* **sources:** offer to turn a switched-off library site back on from its page ([#175](https://github.com/Ryuu3rs/storyhoard-extension/issues/175)) ([aaa48d3](https://github.com/Ryuu3rs/storyhoard-extension/commit/aaa48d3701e32b07ee308954bade7c246ed81965))
* **sources:** read a new title's real name instead of its title number ([#149](https://github.com/Ryuu3rs/storyhoard-extension/issues/149)) ([f5ea2f0](https://github.com/Ryuu3rs/storyhoard-extension/commit/f5ea2f0170cfe11f61581b1d971bccb874bc1b05))
* **sync:** give titles pulled from the account a source link ([#150](https://github.com/Ryuu3rs/storyhoard-extension/issues/150)) ([38c63b6](https://github.com/Ryuu3rs/storyhoard-extension/commit/38c63b6c504639a6b0d265ba07cef1d0f08aa259))
* **sync:** restore gist backups larger than 1 MB ([#170](https://github.com/Ryuu3rs/storyhoard-extension/issues/170)) ([9e8dc17](https://github.com/Ryuu3rs/storyhoard-extension/commit/9e8dc17ab1527b2cd0b8c5a076553741becf3103))
* track reads after a series moves, and add titles without an AniList id ([#173](https://github.com/Ryuu3rs/storyhoard-extension/issues/173)) ([a9d49ce](https://github.com/Ryuu3rs/storyhoard-extension/commit/a9d49ce4619f72c7b843898cd8ba68c8315bf8d3))
* **updates:** show sites to turn back on before the first check ([#183](https://github.com/Ryuu3rs/storyhoard-extension/issues/183)) ([18052a9](https://github.com/Ryuu3rs/storyhoard-extension/commit/18052a928f89bca7fa5f19b813e9d373f0bdb719))
* **updates:** stop counting other languages when a title's own language is taken down ([#151](https://github.com/Ryuu3rs/storyhoard-extension/issues/151)) ([d24f172](https://github.com/Ryuu3rs/storyhoard-extension/commit/d24f172b7335c4e931e7c5e8b5b58894feefeab2))

## [0.32.2](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.32.1...v0.32.2) (2026-11-05)


### Bug Fixes

* **community:** require a secret, and wait for opt-in before title lookups ([#145](https://github.com/Ryuu3rs/storyhoard-extension/issues/145)) ([0bfb3f2](https://github.com/Ryuu3rs/storyhoard-extension/commit/0bfb3f2914b31f003a32405ca6a6625d1e4471c1))
* keep deletes until the account has them, say when sync fails, honour Firefox's data choice ([#144](https://github.com/Ryuu3rs/storyhoard-extension/issues/144)) ([e846284](https://github.com/Ryuu3rs/storyhoard-extension/commit/e8462847234f217b328aed0bc069e4b2ff8104a3))

## [0.32.1](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.32.0...v0.32.1) (2026-11-04)


### Bug Fixes

* **discover:** find titles by their other names, and open the library on updates ([#141](https://github.com/Ryuu3rs/storyhoard-extension/issues/141)) ([fb002d5](https://github.com/Ryuu3rs/storyhoard-extension/commit/fb002d5fd441dff5c483ba00febf5cdbb586e406))
* **sync:** keep a moved title on the account ([#140](https://github.com/Ryuu3rs/storyhoard-extension/issues/140)) ([404f41e](https://github.com/Ryuu3rs/storyhoard-extension/commit/404f41ecaab7b9866b5703dec9dc58d0026bb9a6))

## [0.32.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.31.0...v0.32.0) (2026-11-04)


### Features

* **account:** link-handoff scaffold + onboarding funnel events (H34 Phase A, flagged off) ([#130](https://github.com/Ryuu3rs/storyhoard-extension/issues/130)) ([9b7d073](https://github.com/Ryuu3rs/storyhoard-extension/commit/9b7d073b53cd38dddc15c3ff3e30f49d7a7e32e2))
* **updates:** prompt when a site blocks update checks, and fix chapter tracking ([#137](https://github.com/Ryuu3rs/storyhoard-extension/issues/137)) ([a9dffe0](https://github.com/Ryuu3rs/storyhoard-extension/commit/a9dffe074a0e83ef7518e68110f7cc7894d9c28e))


### Bug Fixes

* **detect:** recognise bare-number chapter urls under a reader directory ([#135](https://github.com/Ryuu3rs/storyhoard-extension/issues/135)) ([382c482](https://github.com/Ryuu3rs/storyhoard-extension/commit/382c482d674e4ec516dbe4b7daaa3a5fc5d7539d))
* **detect:** recognise flat per-title chapter URLs (title and chapter in one segment) ([#133](https://github.com/Ryuu3rs/storyhoard-extension/issues/133)) ([cdd2591](https://github.com/Ryuu3rs/storyhoard-extension/commit/cdd25916ea007153ade85e76ec06e317ad627b1b))
* **panel:** bughunt fixes + official-source dropdown and next from the page ([#128](https://github.com/Ryuu3rs/storyhoard-extension/issues/128)) ([a4f6923](https://github.com/Ryuu3rs/storyhoard-extension/commit/a4f6923cc13ccfd6d90a72ab3f89e3c6d718fc7f))
* **reader:** show continuous scroll progressively on page-at-a-time readers ([#132](https://github.com/Ryuu3rs/storyhoard-extension/issues/132)) ([ab11684](https://github.com/Ryuu3rs/storyhoard-extension/commit/ab116847678c8b2771e5b6380f22e968a8ec59db))
* **updates:** follow moved series, and keep the panel on the chapter ([#138](https://github.com/Ryuu3rs/storyhoard-extension/issues/138)) ([3d35bf1](https://github.com/Ryuu3rs/storyhoard-extension/commit/3d35bf166b73ce126787e022c750c7187c17f701))
* **updates:** identify the extension on its own background requests ([#136](https://github.com/Ryuu3rs/storyhoard-extension/issues/136)) ([b3eac50](https://github.com/Ryuu3rs/storyhoard-extension/commit/b3eac50bb96353cf8dcc5c7d021f18d6d32228f8))
* **updates:** list the titles that need relinking and make the support log safe to share ([#131](https://github.com/Ryuu3rs/storyhoard-extension/issues/131)) ([41e9f18](https://github.com/Ryuu3rs/storyhoard-extension/commit/41e9f1832e6028f34d4177bf8f5f387adfb2a86a))

## [0.31.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.30.0...v0.31.0) (2026-10-11)


### Features

* **panel:** universal on-site tracking + Follow-this-site (P1-P3) ([#127](https://github.com/Ryuu3rs/storyhoard-extension/issues/127)) ([aeec7b9](https://github.com/Ryuu3rs/storyhoard-extension/commit/aeec7b961eed97015368307b4957138d31a59e47))


### Bug Fixes

* **ci:** pass --repo to gh release upload in the AMO attach step ([#123](https://github.com/Ryuu3rs/storyhoard-extension/issues/123)) ([2b54873](https://github.com/Ryuu3rs/storyhoard-extension/commit/2b548737f832353e6868c9994e20bd25d1bd92bf))
* **panel:** resolve the on-site panel on first visit instead of hanging ([#126](https://github.com/Ryuu3rs/storyhoard-extension/issues/126)) ([e3f00a7](https://github.com/Ryuu3rs/storyhoard-extension/commit/e3f00a7c9cdcce657a94d204e1cdfdab87e5cc91))
* **updates:** gate the Firefox update banner on the signed .xpi ([#125](https://github.com/Ryuu3rs/storyhoard-extension/issues/125)) ([14320e9](https://github.com/Ryuu3rs/storyhoard-extension/commit/14320e9fa104aada2d625cbdd51f7f4b6115f801))

## [0.30.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.29.0...v0.30.0) (2026-10-08)


### Features

* **account:** show Scales balance in the sidebar footer ([#121](https://github.com/Ryuu3rs/storyhoard-extension/issues/121)) ([ab6875b](https://github.com/Ryuu3rs/storyhoard-extension/commit/ab6875bb80f790321746bfa9d2d30ad42375e1b1))
* continuous scroll on more paginated readers ([#108](https://github.com/Ryuu3rs/storyhoard-extension/issues/108)) ([98eea95](https://github.com/Ryuu3rs/storyhoard-extension/commit/98eea95ec2425c6cb7906711e54a7da19579c1b8))
* **engine:** profile format 2 - chapter-list fetch, no image extraction ([#110](https://github.com/Ryuu3rs/storyhoard-extension/issues/110)) ([936485c](https://github.com/Ryuu3rs/storyhoard-extension/commit/936485c45a79286576ad2375b8d79fa01ffca1e9))
* **engine:** ship profile sources in normal builds + background refresh for profile-backed sources ([#111](https://github.com/Ryuu3rs/storyhoard-extension/issues/111)) ([3955144](https://github.com/Ryuu3rs/storyhoard-extension/commit/3955144bbaa364f80efeb5ca9777439f06786dd5))
* **migration:** one-time source seed so library rows survive adapter removal ([#112](https://github.com/Ryuu3rs/storyhoard-extension/issues/112)) ([c1cb4d0](https://github.com/Ryuu3rs/storyhoard-extension/commit/c1cb4d043ef4fad79feaf3578550364756720770))
* on-site reader v2 - no-gap, fullscreen, keyboard, synced prefs, popup blocker + panel harness ([#102](https://github.com/Ryuu3rs/storyhoard-extension/issues/102)) ([cb2d6cd](https://github.com/Ryuu3rs/storyhoard-extension/commit/cb2d6cdaeec5fd946c9bb1b1c21e58e2b72db01e))
* persist continuous-scroll + reader theme per title ([#105](https://github.com/Ryuu3rs/storyhoard-extension/issues/105)) ([a922c2c](https://github.com/Ryuu3rs/storyhoard-extension/commit/a922c2cc5f3e715b189bf66f0ef8d02bb54564be))
* **sources:** broader site support from the toolbar popup ([#113](https://github.com/Ryuu3rs/storyhoard-extension/issues/113)) ([c31c5dd](https://github.com/Ryuu3rs/storyhoard-extension/commit/c31c5ddc5d160908804cf26bb9e8e2ab096bb9be))
* **sources:** read script-built chapter lists via tab render, observe lists on visit and schedule rate-limited renders ([#119](https://github.com/Ryuu3rs/storyhoard-extension/issues/119)) ([9a7e08b](https://github.com/Ryuu3rs/storyhoard-extension/commit/9a7e08b2804dad8e5ef48529b257edac4385c41d))
* **sources:** universal chapter number parsing, ranked reader detection and text-numbered profiles ([#118](https://github.com/Ryuu3rs/storyhoard-extension/issues/118)) ([049e065](https://github.com/Ryuu3rs/storyhoard-extension/commit/049e06515c4dd4f3edee0927afb7b146c56d67ef))
* uniform panel on all sites + fix always-visible "Open best" ([#109](https://github.com/Ryuu3rs/storyhoard-extension/issues/109)) ([118784c](https://github.com/Ryuu3rs/storyhoard-extension/commit/118784cd8d58f323092534b9a5aff9a13cb062c8))


### Bug Fixes

* grant-access regression, unreadable panel buttons, robust pop-up blocker ([#104](https://github.com/Ryuu3rs/storyhoard-extension/issues/104)) ([876b5d8](https://github.com/Ryuu3rs/storyhoard-extension/commit/876b5d84cd9a309d104a74e35cd5ae692069e913))
* preserve per-title fields on relink/merge + sync-contract and race bugs ([#107](https://github.com/Ryuu3rs/storyhoard-extension/issues/107)) ([1e58942](https://github.com/Ryuu3rs/storyhoard-extension/commit/1e5894254b560698475fc69d1fe1364ce31735aa))
* **sources:** cold-start gate, persist-before-register, restore resync, engine slug and chapter fixes ([#117](https://github.com/Ryuu3rs/storyhoard-extension/issues/117)) ([a305ffa](https://github.com/Ryuu3rs/storyhoard-extension/commit/a305ffa5bfc9172ebde6dc324adb05615a4b8852))
* **sources:** cold-start race, capture metadata, tracking-only honesty and setup UX ([#115](https://github.com/Ryuu3rs/storyhoard-extension/issues/115)) ([8705dc4](https://github.com/Ryuu3rs/storyhoard-extension/commit/8705dc4d35e9ae775fca1d88c0eeedb678cf20c6))
* **sources:** harden source handling against displacement, tampering and SSRF ([#114](https://github.com/Ryuu3rs/storyhoard-extension/issues/114)) ([3443454](https://github.com/Ryuu3rs/storyhoard-extension/commit/34434546ba79d3e5014f3ebe9ae2d01d57d6f124))
* **sources:** require held host access, tighten scope, ReDoS and redirect checks for source handling ([#116](https://github.com/Ryuu3rs/storyhoard-extension/issues/116)) ([5f549b0](https://github.com/Ryuu3rs/storyhoard-extension/commit/5f549b00df066ca7dbe1761d205c4c6881efa7df))
* **updates:** scope new-chapter detection and counts to the preferred language ([#122](https://github.com/Ryuu3rs/storyhoard-extension/issues/122)) ([585aea8](https://github.com/Ryuu3rs/storyhoard-extension/commit/585aea893193631e684cff2d5cdd917b36e2835a))

## [0.29.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.28.0...v0.29.0) (2026-10-04)


### Features

* on-site reading pivot - retire in-app reader, add best-version ranking ([#97](https://github.com/Ryuu3rs/storyhoard-extension/issues/97)) ([2dd76ea](https://github.com/Ryuu3rs/storyhoard-extension/commit/2dd76ea84c3a1b09aea0eaa8f1d69a1dd423b855))

## [0.28.0](https://github.com/Ryuu3rs/storyhoard-extension/compare/v0.27.0...v0.28.0) (2026-09-29)


### Features

* source-independent import + status cards + weeb.ltd deep-link ([#92](https://github.com/Ryuu3rs/storyhoard-extension/issues/92)) ([fa10b55](https://github.com/Ryuu3rs/storyhoard-extension/commit/fa10b553dfe28861b1c6f4443fc31c637771f93d))
* **sources:** add a source ([#96](https://github.com/Ryuu3rs/storyhoard-extension/issues/96)) ([fc89186](https://github.com/Ryuu3rs/storyhoard-extension/commit/fc89186f2f3f2d9750e08f6c80d3b8fc467bd483))

## [0.27.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.26.0...v0.27.0) (2026-09-26)


### Features

* rebrand to StoryHoard ([#90](https://github.com/Ryuu3rs/AMR-Next/issues/90)) ([8e4d5eb](https://github.com/Ryuu3rs/AMR-Next/commit/8e4d5ebe149f79d37a8a74b291402fa57dacec77))
* **resolver:** manual Find source + adopt (slice 3) ([#88](https://github.com/Ryuu3rs/AMR-Next/issues/88)) ([8fe33f8](https://github.com/Ryuu3rs/AMR-Next/commit/8fe33f8f7e9d5a41e390be85ffd71131344c9029))

## [0.26.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.25.0...v0.26.0) (2026-09-26)


### Features

* **import:** Mangayomi format + ci: decouple AMO submission ([#85](https://github.com/Ryuu3rs/AMR-Next/issues/85)) ([90d4ed7](https://github.com/Ryuu3rs/AMR-Next/commit/90d4ed767e071e4b58c095c580d4dcc70ba8e832))
* **resolver:** source-resolver core (slices 0-2, read-only) ([#86](https://github.com/Ryuu3rs/AMR-Next/issues/86)) ([667fc32](https://github.com/Ryuu3rs/AMR-Next/commit/667fc32eec27a2f992c7acbf918d9ec10b8ece15))

## [0.25.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.24.0...v0.25.0) (2026-09-25)


### Features

* **import:** import Mihon/Tachiyomi libraries for tracking ([#83](https://github.com/Ryuu3rs/AMR-Next/issues/83)) ([6be373a](https://github.com/Ryuu3rs/AMR-Next/commit/6be373a48bfa2bc1e2528a51a91636de8bb83939))

## [0.24.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.23.0...v0.24.0) (2026-09-25)


### Features

* **library:** carry optional canonical workId on library rows ([#81](https://github.com/Ryuu3rs/AMR-Next/issues/81)) ([fb3d441](https://github.com/Ryuu3rs/AMR-Next/commit/fb3d441a9b7bf449fe55759ac77607fd3b8affa1))

## [0.23.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.22.0...v0.23.0) (2026-09-25)


### Features

* **privacy:** default-on usage analytics + canonical privacy policy ([#79](https://github.com/Ryuu3rs/AMR-Next/issues/79)) ([3693775](https://github.com/Ryuu3rs/AMR-Next/commit/369377559be6c1b1f9fd6056f05e074f3fa619e6))

## [0.22.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.21.1...v0.22.0) (2026-09-21)


### Features

* **sync:** sync notes, tags, flags and per-title reader overrides across devices ([b9b7a4e](https://github.com/Ryuu3rs/AMR-Next/commit/b9b7a4e82409b64245da8ef25ab3da93b333e435))
* **tracking:** mark chapters read when opened on the source site ([129508e](https://github.com/Ryuu3rs/AMR-Next/commit/129508e32b8c80e5de363801b43509fa994df336))


### Bug Fixes

* **discover:** search a suggestion's alternate titles so romaji-only manhwa resolve ([295096d](https://github.com/Ryuu3rs/AMR-Next/commit/295096dfc65c5905292eb42cdc7d68e919929605))
* **reader:** read downloaded chapters offline instead of erroring ([d12044e](https://github.com/Ryuu3rs/AMR-Next/commit/d12044ef1157e50a51447534fd377303a95175c6))
* **sync,library:** stamp updatedAt on edits so they push; caught-up un-pauses ([6669283](https://github.com/Ryuu3rs/AMR-Next/commit/6669283da7bb11d36cced85baa684cad21ee4a93))
* **updates:** bucket retired/unlinked/unparseable sources as 'needs relink', not eternal failures ([59479df](https://github.com/Ryuu3rs/AMR-Next/commit/59479df6add7e2d7106a79b326e7971974d25dc1))

## [0.21.1](https://github.com/Ryuu3rs/AMR-Next/compare/v0.21.0...v0.21.1) (2026-09-17)


### Bug Fixes

* **build:** don't stamp the dev-dirty + on tagged or CI release builds ([0c9ee5d](https://github.com/Ryuu3rs/AMR-Next/commit/0c9ee5de7e1031060d1fa88e7ae8c762997dbd6e))

## [0.21.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.20.0...v0.21.0) (2026-09-16)


### Features

* **account:** link a weeb.ltd account and sync the library ([9e2f739](https://github.com/Ryuu3rs/AMR-Next/commit/9e2f7390784f98c08aaebbb411f19a1cf92988fd))
* **account:** link the community id to the weeb.ltd account ([3dcfb42](https://github.com/Ryuu3rs/AMR-Next/commit/3dcfb426f8e341ad6f2c982d6ad168dc784aa8ae))
* **app:** IA refresh - Discover replaces Home, Activity tab, start-page setting ([4965cfc](https://github.com/Ryuu3rs/AMR-Next/commit/4965cfca35f687b0ad4bf079fb53d275a3a4958a))
* **app:** move the weeb.ltd account link into Settings so the site's instructions match ([b2a56e9](https://github.com/Ryuu3rs/AMR-Next/commit/b2a56e90f33affc732ef92ec25550fa5d3713a02))
* **app:** nicer placeholder covers for titles with no/broken image ([49c5a82](https://github.com/Ryuu3rs/AMR-Next/commit/49c5a8275fa47f72e79990b4ebf6cc4c7722b3ca))
* **app:** settings hub with section rail, find-a-setting filter, and card grid ([2b85d24](https://github.com/Ryuu3rs/AMR-Next/commit/2b85d24eea76c28f056cf47502beae16cd9f80da))
* **app:** unify On Hold and Paused; detail modal status cleanup ([272e9d3](https://github.com/Ryuu3rs/AMR-Next/commit/272e9d306eda99794990567f14d507a6e29f2823))
* **app:** weeb.ltd Community nav + footer link, gated on setting and reachability ([cdeb65f](https://github.com/Ryuu3rs/AMR-Next/commit/cdeb65f9d0f815f97fbb687cf7a912b4d3edee36))
* **community:** affiliate click tracking + admin aggregate ([75c4699](https://github.com/Ryuu3rs/AMR-Next/commit/75c4699d846654d8b5bba245f2611f928e865938))
* **community:** consent-gated data collection, GDPR controls, and install counts ([094647b](https://github.com/Ryuu3rs/AMR-Next/commit/094647b34e6328c5c6be15a67d2b40683273a77e))
* **community:** owner announcements + admin dashboard API ([9f48bd9](https://github.com/Ryuu3rs/AMR-Next/commit/9f48bd97a389c23d0c0e803f62346c22d2c841d2))
* **community:** per-chapter read counts, genre backfill across events, and source-suffix title cleanup ([7ca6242](https://github.com/Ryuu3rs/AMR-Next/commit/7ca6242c44d6bcce90370781ecb87e0331fe9845))
* **data:** optional passphrase-encrypted backups (AES-GCM) ([a190efe](https://github.com/Ryuu3rs/AMR-Next/commit/a190efe242828cefafe0ca034e47bb2ecd061e8c))
* **discover:** add community-trending rail ([2385322](https://github.com/Ryuu3rs/AMR-Next/commit/23853224fa1c8c3536bdc532861794dea22ec17b))
* **discover:** add continue-the-series rail from AniList sequels ([6574d7f](https://github.com/Ryuu3rs/AMR-Next/commit/6574d7ff22ce833148c834198860dfc394076b57))
* **discover:** backfill thin suggestion pools with top-genre picks ([0640cb7](https://github.com/Ryuu3rs/AMR-Next/commit/0640cb74878a990987967bcb77a8c36e0f40a3ef))
* **discover:** confirmation toast on quick-add (mark read / plan-to-read) ([c81f674](https://github.com/Ryuu3rs/AMR-Next/commit/c81f674b249c2b18798b250408617e83f1994a69))
* **discover:** Find + More menu to log a suggestion as read or plan-to-read ([2ad6ec5](https://github.com/Ryuu3rs/AMR-Next/commit/2ad6ec558a4bfc2352481a5dabd7bfe1f6e8ee97))
* **discover:** source search in a popover, clearable, self-timing add notice ([92df068](https://github.com/Ryuu3rs/AMR-Next/commit/92df0685a385b35c429069b74dc97e93670a2f07))
* **discover:** weight by AniList rec strength, add hidden-gems rail ([fa8ab49](https://github.com/Ryuu3rs/AMR-Next/commit/fa8ab492988db8a63af9d388ad603a29a365ac29))
* **discover:** weight recs by rating/status, add not-interested + mix-it-up ([f5a9a2a](https://github.com/Ryuu3rs/AMR-Next/commit/f5a9a2a1af6b1e3348076dd487b9a1b20e998b8d))
* **library:** bulk set status in Select mode ([e80e0aa](https://github.com/Ryuu3rs/AMR-Next/commit/e80e0aa922912c9b9f3184f7b27533b497c466fd))
* **library:** escalate the filter box to an all-source search ([e0f6949](https://github.com/Ryuu3rs/AMR-Next/commit/e0f6949239ebe408cc8118def7ce225fd2256131))
* **library:** manual genre/metadata backfill; tags vs genres finalized ([0a1adc3](https://github.com/Ryuu3rs/AMR-Next/commit/0a1adc3d7142aa78a42061fbd7e594d1be698168))
* **library:** updates-first default, status counts, New/New-ch badges, Tools menu ([d3da2a1](https://github.com/Ryuu3rs/AMR-Next/commit/d3da2a16e284cca38e820a38730f2ee67a0ee2bf))
* **popup:** unread-first library overview in the toolbar popup ([330f48e](https://github.com/Ryuu3rs/AMR-Next/commit/330f48e9dfcc588a9e37dd6e91f43f8e30b78043))
* **reader:** default view setting, per-title page-width override, fix fast-click page jump ([ab652cd](https://github.com/Ryuu3rs/AMR-Next/commit/ab652cddf9d9364d8799311698b913cab7eecc36))
* **sources:** add a source with novel URLs and per-site Ko-fi links ([6a5fe74](https://github.com/Ryuu3rs/AMR-Next/commit/6a5fe74ff6a7c5ffbf5803666b5532ef3f0f7dfe))
* **sources:** add a source ([a309361](https://github.com/Ryuu3rs/AMR-Next/commit/a3093612fc56eaa1a54ec5d7b486b4e85a8526f2))
* **sources:** tip links for more sources ([4ff95f0](https://github.com/Ryuu3rs/AMR-Next/commit/4ff95f0d3c975f6e124cfc8cc842f400c520031a))


### Bug Fixes

* **app:** center Community nav entry to match other sidebar items ([27b1e22](https://github.com/Ryuu3rs/AMR-Next/commit/27b1e22a6acaf85b5895c9ae0bee3f7b79cb1cea))
* **community:** allowlist title normalization, safe chapter dedup, rating alignment ([b119269](https://github.com/Ryuu3rs/AMR-Next/commit/b1192695c9cbb2c705a3482329d055d3fd36e937))
* **community:** guard /events shape, serialize tombstones, fix sync boundary, guard json_each ([8532287](https://github.com/Ryuu3rs/AMR-Next/commit/8532287f15f0acf9effdc1c1c2b8c316e6cd3e62))
* **deps:** bump hono 4.13.5 + @hono/node-server 1.19.17 (moderate CVEs) ([4f8001a](https://github.com/Ryuu3rs/AMR-Next/commit/4f8001a665f92a11bc77f345183a90da9ed22f1d))
* **discover,library,updates:** podium sizing, select-mode checkbox + bulk caught-up, de-conflate bot-block skips ([2e0186e](https://github.com/Ryuu3rs/AMR-Next/commit/2e0186e91dd600e30b19b7a204852fed6685a838))
* **discover:** don't blank the page when a refresh can't reach AniList ([acd3764](https://github.com/Ryuu3rs/AMR-Next/commit/acd376471816e49a1c748ace1f73582bd36402f1))
* **discover:** fixed-size centered podium, full-width layout, centered top controls ([00a41cd](https://github.com/Ryuu3rs/AMR-Next/commit/00a41cd449d3ca32f5e746c14f3d0e850a950c1d))
* **discover:** keep quick-added titles out of suggestions (no stale-cache flash-back) ([d732952](https://github.com/Ryuu3rs/AMR-Next/commit/d7329528ef601f642217eb29e2844c182f5211bb))
* **discover:** quick-add sent a Svelte $state proxy array (unclonable) - spread genres to a plain array ([fbc1b0d](https://github.com/Ryuu3rs/AMR-Next/commit/fbc1b0d4720ab3db3731c4016e576ec9b164ce08))
* **discover:** stop full-width main overflowing the shell horizontally ([625c0e4](https://github.com/Ryuu3rs/AMR-Next/commit/625c0e4559f9219dc2274b7e0a77960ec6d14576))
* **discover:** visible Mix it up toggle, editor-picks cold-start empty state ([0dc64c2](https://github.com/Ryuu3rs/AMR-Next/commit/0dc64c23420457c5a4289e991d2af957397c9195))
* **library:** don't flag already-read Discover adds as needing a source ([61921cf](https://github.com/Ryuu3rs/AMR-Next/commit/61921cf66a187b9da3c878c316831de234ad99ea))
* **library:** responsive duplicate merge + keep-source picker ([9327468](https://github.com/Ryuu3rs/AMR-Next/commit/93274682810a6dfb10ea0a10f166ae6023f5ec8e))
* **sources:** parse the full chapter anchor (real inners are ~1.4KB, not &lt;400) ([07a5544](https://github.com/Ryuu3rs/AMR-Next/commit/07a554477f633a009d7ef0cb7c91f79ccb58f36f))
* **privacy:** point policy URL at the live host privacy.weeb.ltd ([2613b11](https://github.com/Ryuu3rs/AMR-Next/commit/2613b11d7a502d0b9312ccd5f6c3a1b5141e7467))
* **reader,discover:** bughunt fixes - preserve per-title width, show empty search, onboarding on cold start ([989dcda](https://github.com/Ryuu3rs/AMR-Next/commit/989dcda6174b7036bdb3ad30bd6be2d4c8bb512f))
* **reader:** capture JS-injected pages in tab render (truncated chapters) ([1ddfd44](https://github.com/Ryuu3rs/AMR-Next/commit/1ddfd444983c7a1418324eb91010cf85495e1fae))
* **reader:** immersive top bar so it stops limiting image size ([6888a54](https://github.com/Ryuu3rs/AMR-Next/commit/6888a54d79544e4de77e0943c883c91548d67bc1))


### Performance Improvements

* **suggestions:** cache AniList recommendations per seed to stop hammering AniList ([e6726f4](https://github.com/Ryuu3rs/AMR-Next/commit/e6726f489efcc562209f3e7b440a2248e3dbfbb7))

## [0.20.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.19.0...v0.20.0) (2026-08-23)


### Features

* **anilist:** bidirectional reading-status sync (push/pull, last-writer) ([b261a00](https://github.com/Ryuu3rs/AMR-Next/commit/b261a0042c5e9ad1c5cdea964e0436a042d6cf41))
* **anilist:** import completed titles as completed + planning opt-out ([5df2e6b](https://github.com/Ryuu3rs/AMR-Next/commit/5df2e6baf683059f95721ca4d8d80baec8de5647))
* **discover:** lead with top picks + genre filter; align card buttons; show build marker ([9de9a75](https://github.com/Ryuu3rs/AMR-Next/commit/9de9a7569fffcf1dfb7b80c8893744e9998a82ef))
* **discover:** rename Suggestions to Discover with because-you-read + genre rails and find-similar ([b7412f7](https://github.com/Ryuu3rs/AMR-Next/commit/b7412f7b7d79ceca51ddd5ec0606725a59bea44d))
* **library:** add 'Updates' filter for titles with new chapters; scope Find better sources ([0f176be](https://github.com/Ryuu3rs/AMR-Next/commit/0f176becfcd5a13fc8bc7257b07b5cd1757372f1))
* **library:** detect rotated-slug duplicates so the merge tool catches them ([3d17bb0](https://github.com/Ryuu3rs/AMR-Next/commit/3d17bb00f20b54ed99b073cedd8ea736187bb092))
* **reader:** Actual-size fit (native resolution), configurable double-page gap, fix stray x-overflow ([31fc7da](https://github.com/Ryuu3rs/AMR-Next/commit/31fc7da4383f0e2cd8b37865d176fa5bd9334e47))
* **reader:** add Fill width page-fit so pages fill the screen (no lateral borders) ([db6b31f](https://github.com/Ryuu3rs/AMR-Next/commit/db6b31f7f302c2795be2e4e9b9f23dedf7230eee))
* **reader:** filter chapter list and prev/next by preferred language ([fbccdc7](https://github.com/Ryuu3rs/AMR-Next/commit/fbccdc70abee014d1d57757018ed5bd9ae9defd0))
* **reader:** make Double-page a paged flip view (arrows + wheel), not a scroll ([4f38275](https://github.com/Ryuu3rs/AMR-Next/commit/4f382753cdbb92e5493dfad0b9f047c86b1828a9))
* **reader:** make Fit width actually fill; add a Page width slider ([5aa1b3d](https://github.com/Ryuu3rs/AMR-Next/commit/5aa1b3d5080a91641c60474e52b2b8be265acfb4))
* **seed:** give recognizable sample titles real AniList ids so Discover demonstrates ([ac72f33](https://github.com/Ryuu3rs/AMR-Next/commit/ac72f3371a697a1eab760c2daa5309bf3f6f7e2c))
* **suggestions:** filter the Suggested tab by genre, title, community, and sort ([34f4047](https://github.com/Ryuu3rs/AMR-Next/commit/34f4047e46a3999ff324d82b2fae49c98f6a97c8))
* **updates:** in-app download button for the matching browser build ([34602bd](https://github.com/Ryuu3rs/AMR-Next/commit/34602bdfccc89040eef409922b0b094980bf7691))


### Bug Fixes

* **anilist:** dedup custom-list import entries; scope a source's next-page + guard episode_no ([7513735](https://github.com/Ryuu3rs/AMR-Next/commit/7513735b6b9de7dab63b5f1b9dc8b25ac573d5df))
* **anilist:** base status-sync explicit flag on the resolved kind, not raw readingStatus ([ae7beb5](https://github.com/Ryuu3rs/AMR-Next/commit/ae7beb577dda033f1c87ec30b8c78a3629764617))
* **anilist:** gate completed on real publication status; skip light novels; import nsfw + authors ([0cd8992](https://github.com/Ryuu3rs/AMR-Next/commit/0cd8992413899ba0933959a9a6e2191f66507cb6))
* **sources:** stop duplicate library entries on slug rotation; dedupe chapter-count stats ([4bfbea8](https://github.com/Ryuu3rs/AMR-Next/commit/4bfbea81f785f4d0297db488c02c9c953f80cdf7))
* **sources:** track reader progress + stop duplicate/renamed entries under slug rotation ([00e396c](https://github.com/Ryuu3rs/AMR-Next/commit/00e396cbf4d31ba9f22d384c9091db5c71125b84))
* **bookmarks:** star the right page/chapter, guard orphans, make toggle atomic ([2300e22](https://github.com/Ryuu3rs/AMR-Next/commit/2300e22c2e89fe32ce1c591e14aa584aba683dfc))
* bughunt sweep of the 0.20.0 diff (AniList sync, backfill, reader capture) ([b601b24](https://github.com/Ryuu3rs/AMR-Next/commit/b601b24ed474a0795b9fbb4b2cbbc215c253172c))
* **capture:** clear internal-tab markers after tab removal; retry slug-title recovery on later visits ([140b6c5](https://github.com/Ryuu3rs/AMR-Next/commit/140b6c5661e3d106744ec7b3a1d75e376eccb5f0))
* **sources:** canonicalise resolveChapter id to match listChapters (no duplicate rows) ([afd02d8](https://github.com/Ryuu3rs/AMR-Next/commit/afd02d89494bea0a74b2ce2a578bed020b27c0e5))
* **sources:** populate the chapter list via a manga-page tab render so on-page prev/next works ([2790228](https://github.com/Ryuu3rs/AMR-Next/commit/27902286b52e6076ad7f68e9bb9c97ebb2bcdb46))
* **sources:** seed on-page prev/next from the page's own SSR data ([4439cb8](https://github.com/Ryuu3rs/AMR-Next/commit/4439cb8b1fe8c58f6f138d467bc4782a056b10f4))
* **diagnostics:** log update-check runs and embed a library/unread snapshot ([85cc51e](https://github.com/Ryuu3rs/AMR-Next/commit/85cc51e8022b798ff89de34ed4c9ecf1a7d69ab9))
* **diagnostics:** stop redacting the public community username in the log ([6bf6833](https://github.com/Ryuu3rs/AMR-Next/commit/6bf6833178ecf26bd49167a1331ba2c78bb87658))
* **library:** back up before merge; stop four paths orphaning rows after a concurrent remove ([d63c720](https://github.com/Ryuu3rs/AMR-Next/commit/d63c7206da2844a2acc9ca936fc11a26743bcac8))
* **library:** refresh stale ongoing status so finished series reach Completed; scope siblings to one language ([1d53faa](https://github.com/Ryuu3rs/AMR-Next/commit/1d53faa8a8815068381fd414da913111f5220701))
* **library:** stop the 'lost progress' mislabels - New-ch badge + real chapter number in reader ([d3c9c57](https://github.com/Ryuu3rs/AMR-Next/commit/d3c9c57663f1e0783e87040474bd66a04f9f1857))
* **sources:** dedupe chapters to one row per number; thread reading language ([302b440](https://github.com/Ryuu3rs/AMR-Next/commit/302b4407027986320cbcbd4e366acc6782d49427))
* **sources:** heal poisoned chapter numbers locally + drop phantom next chapter ([a97d103](https://github.com/Ryuu3rs/AMR-Next/commit/a97d1033a99af6ebaddd8ed20bc09d775818d28e))
* **sources:** resolve all chapter pages, not just the lazy-load preload window ([459a91f](https://github.com/Ryuu3rs/AMR-Next/commit/459a91f6b099077afa615df898a4dbf52d7455bc))
* **metadata:** treat AniList's 404 no-match as null; reject combining-mark-only usernames ([192e0ed](https://github.com/Ryuu3rs/AMR-Next/commit/192e0edd92089e26b7340399e08b6ecaae653f78))
* **reader/stats:** double-page completion, page-index clamp, single-page broken banner, merge history dedup ([dc0e3fe](https://github.com/Ryuu3rs/AMR-Next/commit/dc0e3fe3efe2c445b5e374eeb3faa64e2c799a1c))
* **reader:** capture chapter identity before offline export/remove awaits ([12430f1](https://github.com/Ryuu3rs/AMR-Next/commit/12430f11ddf68bb6a7a2e95dd36d1b133364a074))
* **reader:** guard offline download against orphaning, fix stale-chapter races, wrap alarm dispatches ([fdd28aa](https://github.com/Ryuu3rs/AMR-Next/commit/fdd28aa4b90296e54474d3341131f8fa41c0f4c2))
* restore anchor-fallback specials, stop backup restore dropping titles, chunk community sync ([b74e43e](https://github.com/Ryuu3rs/AMR-Next/commit/b74e43eae10d8d080fe62766373827fac37b075d))
* **search:** count source settlements, not matches, in the progress indicator ([ca9cc38](https://github.com/Ryuu3rs/AMR-Next/commit/ca9cc380c4fe5adec9aa38bcf18f5ada34f50c34))
* **search:** guard chapter-list load against stale responses; pin the auto-expanded group ([76f4b14](https://github.com/Ryuu3rs/AMR-Next/commit/76f4b146b9ed17001ed7cd0fb433a21ec7f07089))
* **security:** scope anchor-fallback to the series, redact the log snapshot, guard a source's Next, clear Discover focus ([691fd12](https://github.com/Ryuu3rs/AMR-Next/commit/691fd12bc463575d339dce5456e8b0f2e730ccd0))
* **server:** rate-limit metadata + community read endpoints and cap free-text input ([5f02480](https://github.com/Ryuu3rs/AMR-Next/commit/5f024802aa3cf57d9a8afd7479384a95ed9b33bc))
* **sources:** recover ts-variant chapter lists via anchor fallback; retire 4 dead adapters ([abd7f9a](https://github.com/Ryuu3rs/AMR-Next/commit/abd7f9af8950b13acb2c714611d940951cec7201))
* **stats:** label the all-time Active-days stat so it doesn't contradict the recent heatmap ([4141898](https://github.com/Ryuu3rs/AMR-Next/commit/41418982dc0898e5e8e239d328e86ca1305c6539))
* **stats:** stop in-place sort of a reactive array in the template (Stats tab dead on return) ([d992935](https://github.com/Ryuu3rs/AMR-Next/commit/d9929356ad46e0326d0d082a7bb6eb2a2070fda0))
* **sources:** follow series path move /manga -&gt; /comics; refresh stale health-targets ([e94fc49](https://github.com/Ryuu3rs/AMR-Next/commit/e94fc4905ffbf803ac5fbf7d84e360401d8232c6))

## [0.19.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.18.0...v0.19.0) (2026-08-08)


### Features

* **anilist:** import titles by romaji first so mirror search matches more sources ([b473d46](https://github.com/Ryuu3rs/AMR-Next/commit/b473d4642a11871246e17f2526a0a2e4af70c36a))
* **backup:** daily automatic restore point with partitioned retention ([c2f4f9f](https://github.com/Ryuu3rs/AMR-Next/commit/c2f4f9f47b772a2e3b308cc98c96c1a94ea29380))
* **community:** reserved-name blocklist + emoji-safe username validation ([65e3d25](https://github.com/Ryuu3rs/AMR-Next/commit/65e3d2543f02ec9a154072dab84db193f9a88354))
* **insights:** Stats genre breakdown + Suggestions top-3 podium from the library genre profile ([f0eac9d](https://github.com/Ryuu3rs/AMR-Next/commit/f0eac9d56e1db0370d3d8a9195add9c7816d7b56))
* **library:** persist sort, cap suggestions, auto-backup on update ([dfc7ecb](https://github.com/Ryuu3rs/AMR-Next/commit/dfc7ecb700dd6a0dfbe927e8f787593425cad7a9))
* **library:** reading-status filters, per-title status control, auto-pause + import settings ([7882597](https://github.com/Ryuu3rs/AMR-Next/commit/7882597bba822941c84d05bf3b83e8ed9537a488))
* **library:** reading-status model (paused/dropped/planning), AniList status mapping, auto-pause, sync reconcile ([1267824](https://github.com/Ryuu3rs/AMR-Next/commit/1267824a994ebb343884c4a203c79d3d48600700))
* **reader:** seamless 0-gap spread toggle, fit-height clip, top-bar autohide hotkey ([0fce270](https://github.com/Ryuu3rs/AMR-Next/commit/0fce27052ac7e9f12f981323b76e7d0b7793ad60))
* **reader:** Strip/Single/Double view control, scrollable double spreads, page nav ([973c755](https://github.com/Ryuu3rs/AMR-Next/commit/973c755691991ffc8b9f7cd0ed265285c15a36ec))
* **reader:** tighten the double-page spread and add a first-page offset ([6a1e864](https://github.com/Ryuu3rs/AMR-Next/commit/6a1e864d3e89983ea4718986e630d39fd21be9a0))
* **search:** add library:add so primary click adds any source unread ([60c480e](https://github.com/Ryuu3rs/AMR-Next/commit/60c480eb80f471d508597a23273334c50829d31c))
* **search:** per-source search toggle on Sources tab (preferred mirrors) ([e8b2a5b](https://github.com/Ryuu3rs/AMR-Next/commit/e8b2a5bc9e48510cfde17fccce98a77375f0a93c))
* **search:** primary click adds result to library, modifier-click opens site ([d111b21](https://github.com/Ryuu3rs/AMR-Next/commit/d111b2125e2e15c3a6938661cd0d94db83b4c7d9))
* **sources:** add a Madara source with optional volume-path chapter URLs ([c19f049](https://github.com/Ryuu3rs/AMR-Next/commit/c19f049059205f585285cb0071435a416faa58bb))
* **sources:** add a Next.js source (SSR: search + chapter list + reader scrape) ([eedc97f](https://github.com/Ryuu3rs/AMR-Next/commit/eedc97f25af8226d1fe4e6075cecc2ce6df11432))
* **sources:** alias a moved domain to recover old-domain imports ([1ee9c85](https://github.com/Ryuu3rs/AMR-Next/commit/1ee9c85ada86d1b322536820f32386de1f04cddf))


### Bug Fixes

* **anilist:** make sync reconcile safe (up-front fetch, empty-guard, pre-existing-id snapshot) so it never mass-drops the library ([3b8655a](https://github.com/Ryuu3rs/AMR-Next/commit/3b8655a1c2c9f8d91a7141e4f61202b766cbd3ba))
* **anilist:** track known-membership across syncs so reconcile only drops genuine removals, never enrichment-stamped titles ([43e36b9](https://github.com/Ryuu3rs/AMR-Next/commit/43e36b95a2a698062ca6e075b8e8c296d8d7c0bf))
* **sources:** strip 'Chapter N' suffix from resolved series title ([9cb5e17](https://github.com/Ryuu3rs/AMR-Next/commit/9cb5e172b9cd60e80131a64f419fbf8c0e68d4cf))
* **background:** reset stuck update-progress on throw; update-pending latch; ensureAlarm no period-reset; focus existing dashboard tab ([16066fd](https://github.com/Ryuu3rs/AMR-Next/commit/16066fd1d8e6af3b811ad21715f3f05445d1337d))
* **capture:** mark-read adds a distinct library entry per title ([9663473](https://github.com/Ryuu3rs/AMR-Next/commit/9663473f597240877d6f6541e836afa65a462747))
* **community-server:** vendor username rules so the isolated Docker build resolves ([6232319](https://github.com/Ryuu3rs/AMR-Next/commit/6232319619e596a6cb6990882ba99afe246fb439))
* **db:** preserve anilistId/genres/metadataUpdatedAt/latestChapterAt on chapter recapture ([2db9b2e](https://github.com/Ryuu3rs/AMR-Next/commit/2db9b2eb95ee19e0bf78c5cfca50c309dff0e974))
* **db:** v11 heals Infinity lastReadChapterNumber; guard latest-chapter pick; clear dangling read id on switch; backup signature covers metadata ([7ca8d0b](https://github.com/Ryuu3rs/AMR-Next/commit/7ca8d0b9ebbd3fa5e4d221b6e94e6a13a8df4ceb))
* **insights:** emphasize 1st podium pick with an accent ring instead of scale (no overlap) ([ed7d8db](https://github.com/Ryuu3rs/AMR-Next/commit/ed7d8dbb6337e6c1a1be84146a02dfeb09b8cf8c))
* **library:** Completed requires a finished series (caught-up ongoing stays reading) so mark-read titles stay visible in Ongoing ([9e83aea](https://github.com/Ryuu3rs/AMR-Next/commit/9e83aea30daba41c4853d2a1555b01a7636b3c63))
* **library:** don't mark read titles Completed when latest is unknown; status-aware Surprise Me + updates badge ([c2efb76](https://github.com/Ryuu3rs/AMR-Next/commit/c2efb76071fb1c009a55d8e775012a3432a84015))
* **sources:** reject internal-id chapter numbers in external-track + heal poisoned lastReadChapterNumber so Updates shows real numbers ([c94e7af](https://github.com/Ryuu3rs/AMR-Next/commit/c94e7af09b0c61c014cddc0316384821c794d1f1))
* **reader:** center image at original page-fit (center + margin-auto, not safe-center) ([5e4edc4](https://github.com/Ryuu3rs/AMR-Next/commit/5e4edc4d063f1ee03d18825241f86c999d056f49))
* **reader:** retry a failed page image (backoff) before stranding it on alt text ([93fe88f](https://github.com/Ryuu3rs/AMR-Next/commit/93fe88fd4b542a90c888667c24eef0055e82776e))
* **search:** honor per-source race timeout in streaming; force refreshes suggestions; validate library:add input ([0ad4d6b](https://github.com/Ryuu3rs/AMR-Next/commit/0ad4d6bfb4a15e2187bc38654a5e20dd751a02a7))
* **search:** raise bulk-search race timeout to 10s so it stops missing sources a manual search finds ([8851854](https://github.com/Ryuu3rs/AMR-Next/commit/8851854708d22291c0c19c70f266a4465a60a866))
* **search:** unicode-aware matchesQuery + normalizeTitle (NFC/strip); chapterIdToken uses query key where a source needs it ([001f668](https://github.com/Ryuu3rs/AMR-Next/commit/001f66884deb987432fe0afa1fad7c4bed686199))
* **security:** redact encoded secrets + JWTs in diag log; http(s)-only url guard; strip control chars from cbz filename ([e6c1b01](https://github.com/Ryuu3rs/AMR-Next/commit/e6c1b0109e42c6ae73663c31e9e59eff00c7e8ed))
* **sources:** dash-decimal chapters, year misparse, bare-chapter title, sortkey edge cases ([cc190c0](https://github.com/Ryuu3rs/AMR-Next/commit/cc190c08c07f79a0c5433929285c4e9b731e6852))
* **sources:** newest-500 list, chapter-0, search dupe-slug, genre scoping, unnumbered chapters ([8d3a19e](https://github.com/Ryuu3rs/AMR-Next/commit/8d3a19eb5e8860f5b238f9cfb379a525d023834a))
* **sources:** use ch- chapter prefix so reader resolves chapter URLs ([6bca001](https://github.com/Ryuu3rs/AMR-Next/commit/6bca00195eff37d757b59e89b16b7a0a38952289))
* **sources:** parse Episode-labeled chapters so numbers stop collapsing to 0.NNN ([9c78764](https://github.com/Ryuu3rs/AMR-Next/commit/9c78764569ec305b7d370c1677cb85d2aeac9d82))


### Performance Improvements

* **suggestions:** paginated infinite-scroll render + lazy cover images ([37ba2bc](https://github.com/Ryuu3rs/AMR-Next/commit/37ba2bc6be25bbcae3c27faedfdcad01c7aeb4df))
* **suggestions:** serve cached list instantly and revalidate in the background ([00fa24e](https://github.com/Ryuu3rs/AMR-Next/commit/00fa24e01c1d8c9f3b839479fcef7192afcb91a7))

## [0.18.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.17.0...v0.18.0) (2026-08-04)


### Features

* **anilist:** import your AniList list into the library ([08c9a36](https://github.com/Ryuu3rs/AMR-Next/commit/08c9a3647619f5398cff1b5b36236243586cc3a5))
* **app:** AniList import button and inline tag management ([a62a44a](https://github.com/Ryuu3rs/AMR-Next/commit/a62a44a4fe2016ca2ee54e0ce567b9a998d10ae2))


### Bug Fixes

* **background:** stop crawl churn, tab races and uncancellable search ([6448535](https://github.com/Ryuu3rs/AMR-Next/commit/6448535cbdd698746133609dc825e31bfe84bfeb))
* **covers:** metadata-fallback robustness + AniList import/open guards ([59b4a37](https://github.com/Ryuu3rs/AMR-Next/commit/59b4a37bd0d2f77d93ea99a750e8f417f6cfe677))
* **covers:** recover missing covers from the metadata catalog ([36aadb2](https://github.com/Ryuu3rs/AMR-Next/commit/36aadb2337c11bf90356571edc5e16c5db8dfe82))
* **db:** close import-dedup, progress-ratchet and merge/restore integrity holes ([de94907](https://github.com/Ryuu3rs/AMR-Next/commit/de9490793a28ffe44d5db163e0583ef26734b4b2))
* **reader:** paging, download-state race, progress regression, cleanup ([168ac29](https://github.com/Ryuu3rs/AMR-Next/commit/168ac29332755ae181d055820f34f79ddf3b6a0f))
* **reader:** resume at the last-read chapter, not the latest ([eacb038](https://github.com/Ryuu3rs/AMR-Next/commit/eacb03886dac636ffbe7f36bf006dd1cd27117f9))
* **server:** harden rate limiter and recommender/admin privacy ([0549708](https://github.com/Ryuu3rs/AMR-Next/commit/0549708510c74727bbe6e6c9ae8a57e0edba180b))
* **settings:** keep the update-schedule selection after leaving the tab ([0d31b06](https://github.com/Ryuu3rs/AMR-Next/commit/0d31b06e233317f5ab89b67ca2a48df324f3fc81))
* **sources:** correct chapter parsing in madara and two other sources ([4b634b7](https://github.com/Ryuu3rs/AMR-Next/commit/4b634b725d14e67d548e7b358cabcf2297ec692f))

## [0.17.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.16.0...v0.17.0) (2026-08-02)


### Features

* **anilist:** guide access-token setup in settings ([a5e3d1a](https://github.com/Ryuu3rs/AMR-Next/commit/a5e3d1a1673334e4740ee9ccba48ff830bf9e921))
* **anilist:** make the setup authorize URL copyable ([a3c497c](https://github.com/Ryuu3rs/AMR-Next/commit/a3c497c6d0ef31031e74fd6ef989285721da4f82))
* **community:** rank readers-also-read recommendations by co-occurrence ([8b83802](https://github.com/Ryuu3rs/AMR-Next/commit/8b838020b452328696129c1291a4020dc37d29bb))
* **library:** add a "recently updated" sort ([c9dd9ec](https://github.com/Ryuu3rs/AMR-Next/commit/c9dd9ecb758bed8d379a908490f43072b07c3216))
* **metadata:** add Jikan (MAL) fallback for covers and MAL ids ([4166b86](https://github.com/Ryuu3rs/AMR-Next/commit/4166b8640441fd4daae2bf0804545d106a4067d0))
* **reader:** add a double-page (2-up) spread in paged mode ([050e7da](https://github.com/Ryuu3rs/AMR-Next/commit/050e7da5a6982581518b8b90fe98a0aa2ac49245))
* **search:** collapse duplicate results across mirrors into work cards ([207f04b](https://github.com/Ryuu3rs/AMR-Next/commit/207f04bebfb48db46e28ec37e486bb74e502b5ad))
* **suggestions:** add a content-based Suggestions tab ([6a51378](https://github.com/Ryuu3rs/AMR-Next/commit/6a51378eda10075f25a2a5e1f82d37af51a82aa6))
* **updates:** notify on new chapters after an update check ([e5a064f](https://github.com/Ryuu3rs/AMR-Next/commit/e5a064fe7e6475310b1f516194c1e7774db00785))


### Bug Fixes

* **anilist:** put the token box below the setup steps ([aefbee2](https://github.com/Ryuu3rs/AMR-Next/commit/aefbee27fa292e9456d966094e72f0b23ff2bcfe))
* **community:** block the co-read intersection leak with a k-anonymity floor ([9921c1b](https://github.com/Ryuu3rs/AMR-Next/commit/9921c1b38e39f6ae0e5832d1e489d0ba6d39c7e6))
* **community:** reach the community server from the shipped build ([667d48e](https://github.com/Ryuu3rs/AMR-Next/commit/667d48e7801696b1ea63f507bd351228867699ea))
* **reader:** make the double-page spread lay out side by side ([1bceb14](https://github.com/Ryuu3rs/AMR-Next/commit/1bceb143640fd96214bcdfe330ff3c0befa3b528))
* **sources:** restore update checks on two sources ([b423188](https://github.com/Ryuu3rs/AMR-Next/commit/b423188006fd5f5a4e28f2cf82b56f0d9dcb0381))
* **suggestions:** harden grouping and the handler after a bug hunt ([e175f13](https://github.com/Ryuu3rs/AMR-Next/commit/e175f13b538670fdc28991410e8eddba7f1d40a4))
* **updates:** make failure-log counts honest and add a per-source tally ([c897c26](https://github.com/Ryuu3rs/AMR-Next/commit/c897c26814677d33ebe98602c8412d8bcc7a6528))

## [0.16.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.15.0...v0.16.0) (2026-08-02)


### Features

* add exportable diagnostic log ([24ddbe9](https://github.com/Ryuu3rs/AMR-Next/commit/24ddbe9efa442bbac372a23d84c5ebc1cbdda67f))
* add self-hosted metadata catalog service and vps provider ([ce0326a](https://github.com/Ryuu3rs/AMR-Next/commit/ce0326a88277af4973bb13fe37cac820e46c934e))
* enrich manga status, cover and genres from AniList ([fda3785](https://github.com/Ryuu3rs/AMR-Next/commit/fda37851266ad4bbcaa6fedfe0a04783b7035233))
* mirror library membership to AniList ([c5fa0ca](https://github.com/Ryuu3rs/AMR-Next/commit/c5fa0ca940681e6004c8ba41e1ef2e9223c54c36))
* sync read progress to AniList ([19e915d](https://github.com/Ryuu3rs/AMR-Next/commit/19e915d1c6a21e3ee365671b24411437ea761a38))


### Bug Fixes

* adapter unnumbered-chapter sortKey and HTML entity-decoder crash ([db3df6a](https://github.com/Ryuu3rs/AMR-Next/commit/db3df6a607a8afec27b22bc108a578f30f42393c))
* bug-hunt findings across the AniList/import/log changes ([19afd05](https://github.com/Ryuu3rs/AMR-Next/commit/19afd059647adfb803932023807affb764c24cf2))
* don't let a transient AniList outage poison the metadata cache ([eeb9db1](https://github.com/Ryuu3rs/AMR-Next/commit/eeb9db10d149bd80070f83f708fc6565d0731e66))
* fetch a source's full chapter list ([f4fc279](https://github.com/Ryuu3rs/AMR-Next/commit/f4fc279e12675dca7b520e1517851635264584af))
* harden metadata + community servers ([4106925](https://github.com/Ryuu3rs/AMR-Next/commit/41069254a7ed8a8454714adf16ef3e9dfe768dba))
* import legacy page bookmarks ([5161d0a](https://github.com/Ryuu3rs/AMR-Next/commit/5161d0aaa15c3505b3bc3eca0c6851634325704c))
* import/merge/progress data-integrity holes ([acc559c](https://github.com/Ryuu3rs/AMR-Next/commit/acc559c74ec39fd1d1f0ca306927d361e55c3e30))
* make community reading-history sync opt-in ([02ea77e](https://github.com/Ryuu3rs/AMR-Next/commit/02ea77e7304454c5495181e431f49e7d646d4c35))
* preserve and recover read position for numberless imports ([c9ee034](https://github.com/Ryuu3rs/AMR-Next/commit/c9ee03473dec2edcbb61d1d193c66433af5ac906))
* recover more read progress from legacy imports ([5595689](https://github.com/Ryuu3rs/AMR-Next/commit/55956893b2be1590b18ad9b4fa7f61bbb8d8aa6c))
* restore read progress when switching or reconciling a source ([521b378](https://github.com/Ryuu3rs/AMR-Next/commit/521b3784b8e0bb38645b5afc6fc871310563b6d0))
* revert library/settings controls when their write fails ([574adba](https://github.com/Ryuu3rs/AMR-Next/commit/574adbabe305029ed0b0569f1bc3d5575cf9b23a))
* show read state for unnumbered titles like oneshots ([ad63a71](https://github.com/Ryuu3rs/AMR-Next/commit/ad63a71664092d5cf279163966796267b6de153a))

## [0.15.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.14.1...v0.15.0) (2026-07-31)


### Features

* add a source ([5fca877](https://github.com/Ryuu3rs/AMR-Next/commit/5fca8772130e14d3eeef17a22d02f9765622c491))


### Bug Fixes

* add parseMangaUrl to more source engines ([335d3c2](https://github.com/Ryuu3rs/AMR-Next/commit/335d3c21711da93990da96c3572c813b38858eb2))
* heal external-track metadata for URL-added titles ([5ebe410](https://github.com/Ryuu3rs/AMR-Next/commit/5ebe410c193036ddaec34d207ee5ebe0f535b2b5))

## [0.14.1](https://github.com/Ryuu3rs/AMR-Next/compare/v0.14.0...v0.14.1) (2026-07-31)


### Bug Fixes

* a title added by URL no longer becomes "Chapter" ([0df1451](https://github.com/Ryuu3rs/AMR-Next/commit/0df1451b293d13392921006b24b084fc34188127))

## [0.14.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.13.0...v0.14.0) (2026-07-24)


### Features

* confirm step before bulk-removing titles ([1825993](https://github.com/Ryuu3rs/AMR-Next/commit/1825993815a5c2a7f81c57f873eee70b049f48b0))
* copy-paste failure log on the updates page ([ba7f398](https://github.com/Ryuu3rs/AMR-Next/commit/ba7f3988254d8a76fa75e2719d68a1f6e2a665ac))
* select-all in bulk mode; harden the update failure log ([19c2be8](https://github.com/Ryuu3rs/AMR-Next/commit/19c2be83b5cd90f9ed2c1972adac646d3caf64ef))


### Bug Fixes

* address bug-hunt findings in the update/crawl/status code ([f8b87cb](https://github.com/Ryuu3rs/AMR-Next/commit/f8b87cba3e40a474942a848cc1e8ffb6c8d52861))
* apply a waiting extension update instead of wedging on a long check ([39f1969](https://github.com/Ryuu3rs/AMR-Next/commit/39f1969bd827551d55b57bf718d33d1a1d20e4eb))
* bug-hunt findings - bulk-select data loss, first-track list, log input ([e53793a](https://github.com/Ryuu3rs/AMR-Next/commit/e53793abd7321839587f33308b2421dbc3207451))
* prev/next by addressing chapters via the number in the URL ([078e420](https://github.com/Ryuu3rs/AMR-Next/commit/078e420c2a8fed72d2679950ae5ce4ea999d8868))
* converge-hunt findings - armed-remove snapshot, capture re-crawl, bulk tag ([bd04b12](https://github.com/Ryuu3rs/AMR-Next/commit/bd04b126c63d6c9adfae7d7beecdba1f3f1c8f9d))
* drive unread indicators by chapter number, not chapter id ([b3fe822](https://github.com/Ryuu3rs/AMR-Next/commit/b3fe822cff1e9c8d31b8032321808fa93068e583))
* harden the update-safety and unread-indicator fixes per red-team ([606fec1](https://github.com/Ryuu3rs/AMR-Next/commit/606fec146ba83dac7f3802180b750d54279de8d4))
* library toolbar wraps instead of running off the page ([5ca4f55](https://github.com/Ryuu3rs/AMR-Next/commit/5ca4f558d18583b935cfa7d45330b279d170977d))
* marking a chapter read no longer opens a tab crawl ([e06984d](https://github.com/Ryuu3rs/AMR-Next/commit/e06984d1d51a28256f0ce94ffd2791e0990580bb))
* proactively clear stale update-progress on startup and install ([e09a88f](https://github.com/Ryuu3rs/AMR-Next/commit/e09a88f01419138049b3b81e2c2b330faec7f4cc))
* round-3 bug-hunt - oneshot re-crawl, select-all delete scope, unicode ([6f527fa](https://github.com/Ryuu3rs/AMR-Next/commit/6f527fa7708057d36ac05349bf108dbfc75770b4))
* stop the reader tab-crawl reopening on every live event ([1b0cec1](https://github.com/Ryuu3rs/AMR-Next/commit/1b0cec1fcd04f8a98ac7973320ed0e985164a8e0))

## [0.13.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.12.0...v0.13.0) (2026-07-21)


### Features

* automated source-health tool (npm run health:sources) ([46cae88](https://github.com/Ryuu3rs/AMR-Next/commit/46cae88efdcade900ecfb983c7694c69d1c19f4f))
* repair fallback-tracked library entries, add backup-restore UI ([291a9ac](https://github.com/Ryuu3rs/AMR-Next/commit/291a9acfa8f29ffc006192c98a41e0686ec293a0))


### Bug Fixes

* 3 live-verified source bugs (chapters, series link, search) ([148f368](https://github.com/Ryuu3rs/AMR-Next/commit/148f36835ad0813eeeae8a789f5dae8871ef6b2e))
* 3 missing publishLive calls left open tabs silently stale ([6be770e](https://github.com/Ryuu3rs/AMR-Next/commit/6be770e1872c3bec6ec0501d5b3318280010bffe))
* 5 UI state bugs in the cleanup/backup Data-section tools ([c4e2e8d](https://github.com/Ryuu3rs/AMR-Next/commit/c4e2e8d607f19983a4217fd49e575b809a60318a))
* align reading stats to local days and reconcile re-resolved downloads ([b4ffe39](https://github.com/Ryuu3rs/AMR-Next/commit/b4ffe3917590249869730c5ff76b809d52b90f55))
* a source's search endpoint dropped by /comics 301 to /browse ([6294140](https://github.com/Ryuu3rs/AMR-Next/commit/62941407490cdd240216afc68a5a578f65420aaa))
* bulkRemove/bulkManual left stale UI state on partial failure ([d29dc14](https://github.com/Ryuu3rs/AMR-Next/commit/d29dc14c6cc19b7bf0e4e09420a1d720e28a39ce))
* chapter-cache latestChapterNumber gate missed genuine Chapter 0 ([a798c94](https://github.com/Ryuu3rs/AMR-Next/commit/a798c948d188c931450812bb05aa97675fcc621b))
* correct a search, a title and madara chapter order ([c206fda](https://github.com/Ryuu3rs/AMR-Next/commit/c206fda52ecbd6e6729123978ac084b280b47bdb))
* manual-switch tab fallback, admit unknown-count exact matches ([544a843](https://github.com/Ryuu3rs/AMR-Next/commit/544a843ca46a1a47e33d6dc6f733f07d24d6f553))
* stub-chapter sortKey no longer sorts before Chapter 1 ([521aef2](https://github.com/Ryuu3rs/AMR-Next/commit/521aef212d970595af3ba54cbb6972c1cc542e79))
* madara chapter list sortKey-0 fallback for unparseable titles ([1cef980](https://github.com/Ryuu3rs/AMR-Next/commit/1cef980d239bade871f7ccabb973948dd5857ab0))
* madara title-split regex, bonus-chapter sort order ([801838b](https://github.com/Ryuu3rs/AMR-Next/commit/801838bc1a8552f8c9c0015f8c5b35a0527ac1e1))
* make the v8 cover migration Firefox-safe against upgrade data loss ([31e7e05](https://github.com/Ryuu3rs/AMR-Next/commit/31e7e0512d228dc235e45089a926ad3a1608b3ea))
* malformed [--|] title-split regex in two source engines ([539bb52](https://github.com/Ryuu3rs/AMR-Next/commit/539bb52fb0a75490ca395a084b3b8e4403d7b464))
* a source's search endpoint and result-parsing bug ([dc95569](https://github.com/Ryuu3rs/AMR-Next/commit/dc955698f1b9b0ce0dd763528f9e20065a5694dc))
* badge showing millions of unread chapters ([7fec15f](https://github.com/Ryuu3rs/AMR-Next/commit/7fec15f1c102e295b7f536c27a204a341f3dc428))
* URL scheme migration from /comic/ to /manga/ ([8b32e53](https://github.com/Ryuu3rs/AMR-Next/commit/8b32e530660f51575a05d0f8f8dc46d75a100383))
* a source's search dead due to relative-only href regex ([eb532ef](https://github.com/Ryuu3rs/AMR-Next/commit/eb532efd4fdd34c27e6d4d476821900fb7ca26a2))
* reader:resolve missing publishLive, last of the sibling handlers ([85f480a](https://github.com/Ryuu3rs/AMR-Next/commit/85f480aa7d4073933351d153ab0b958088918f39))
* retire 6 dead source domains; fix a chapter list + age gate ([9ad0c87](https://github.com/Ryuu3rs/AMR-Next/commit/9ad0c87b8b842660c8146390037de5498c0ef8f0))
* retire a dead adapter, harden slug matching ([47443ed](https://github.com/Ryuu3rs/AMR-Next/commit/47443edf4b20ae505aeeda7792e1e1bed4ab882b))
* retire a dead, duplicate adapter ([24f5eec](https://github.com/Ryuu3rs/AMR-Next/commit/24f5eecf02b96111f0efd89b981525239f2110c3))
* stale cleanup Undo banner surviving a manual backup restore ([5dcd7ad](https://github.com/Ryuu3rs/AMR-Next/commit/5dcd7addab4f743ddfb3b714b1becb2aff843e59))
* stop UNNUMBERED_SORT_KEY sentinel leaking into chapter selection ([989b371](https://github.com/Ryuu3rs/AMR-Next/commit/989b3714156c8126c383d847dc08e39f50647e78))
* stop reader Next reopening a background tab endlessly ([f8a0f7e](https://github.com/Ryuu3rs/AMR-Next/commit/f8a0f7e3e7b06f2eac2b8a953c961800f1e346ec))
* trackExternalChapter sortKey-0 fallback clobbered reading progress ([7178267](https://github.com/Ryuu3rs/AMR-Next/commit/717826767a5f4057e851694a8dbec6a0840f4f8b))
* chapter title leaking style/time markup ([a05f6a3](https://github.com/Ryuu3rs/AMR-Next/commit/a05f6a3eef8f8875e359540777fee5ce62684fb4))
* search titles contaminated with "Official" ribbon text ([949c0df](https://github.com/Ryuu3rs/AMR-Next/commit/949c0dff55f1f9f40f1e2eb38df9c5a4fdffbdf0))
* wrap 5 multi-step Dexie writes in transactions, close 2 resurrection races ([0eda2b1](https://github.com/Ryuu3rs/AMR-Next/commit/0eda2b1ac0f2f890be6e83d5bcc7d229aa5b3c9b))
* wrap chapter-cache.ts multi-step writes in transactions ([fad904d](https://github.com/Ryuu3rs/AMR-Next/commit/fad904d5714b445243c58f3905d5ad7a43ea7ee8))

## [0.12.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.11.0...v0.12.0) (2026-07-17)


### Features

* cross-surface live-update bus, silent dashboard refresh ([280008e](https://github.com/Ryuu3rs/AMR-Next/commit/280008e03f62b63622509a3a3c61de46dd32aa02))
* reconcile debug-log export (copy + JSON download) ([1afc9f4](https://github.com/Ryuu3rs/AMR-Next/commit/1afc9f4c2e2298207e702176399bc6508ef2ed5b))


### Bug Fixes

* atomic library:merge handler, closes historyEvents data loss on duplicate merge ([e3dcb9e](https://github.com/Ryuu3rs/AMR-Next/commit/e3dcb9ed91f7b66f288b9f1f1605b4c21998772f))
* audit-driven correctness fixes across UI, background, and adapters ([f73dacb](https://github.com/Ryuu3rs/AMR-Next/commit/f73dacb5c5821239ec8bcbdeb9596fc5c08a50fb))
* auto-link retries next candidate instead of giving up, cleans (Official) markers ([b572148](https://github.com/Ryuu3rs/AMR-Next/commit/b5721485708949da025619377c18b7c89a364e6e))
* cooldown-gate background chapter-list refreshes ([a2a8d97](https://github.com/Ryuu3rs/AMR-Next/commit/a2a8d97e7e5e58c54948ebd33a5f6d0be2a2b91b))
* CORS/source-registry hardening - durable image-CDN grant pattern, two sources retired, search-result chapter number ([3dd53c6](https://github.com/Ryuu3rs/AMR-Next/commit/3dd53c61419858c539cd6828d2263d56a44c2ac1))
* cover object URL doesn't refresh when the cached blob changes ([cb27f71](https://github.com/Ryuu3rs/AMR-Next/commit/cb27f717eb81a2022066941a366ac8fb1334980e))
* cross-source chapter numbers no longer max in merge, update-check no longer false-reports on repoint ([5309ec1](https://github.com/Ryuu3rs/AMR-Next/commit/5309ec10da54f06f4275ad5baa73e55b8f9ece5c))
* import/export data-safety hardening - chapters schema gap, missing bookmarks, partial-success import, pre-import backups ([a872bdc](https://github.com/Ryuu3rs/AMR-Next/commit/a872bdc52d520a4bf3f4a23b5e4f6c62b2df5754))
* two sources completely dead behind origin filter ([412c987](https://github.com/Ryuu3rs/AMR-Next/commit/412c987f30c25e0d129d50e6b43779fc8ba17729))
* progress-completion ratchet, merge chapter-id carry, orphaned covers ([c21b0a6](https://github.com/Ryuu3rs/AMR-Next/commit/c21b0a66b72d649e2a1c54f846b0425f7500e47c))
* reader missing next-chapter controls, slow back-to-dashboard navigation ([e908631](https://github.com/Ryuu3rs/AMR-Next/commit/e908631c5764257eda590523a335535d82786ac9))
* reconcile UI leaking raw network errors, near-duplicate candidate rows ([37cbb4b](https://github.com/Ryuu3rs/AMR-Next/commit/37cbb4bbc623359b5f86f9d82d8a531dd05c847b))
* rename release-please concurrency group to clear a stuck lock ([27a6f17](https://github.com/Ryuu3rs/AMR-Next/commit/27a6f17bf4259d657ee47c2099038b14b903e37d))
* source-registry retirements, madara AJAX modernization, reader nav race, chapter-count pagination, shared entity decoder ([24ecad1](https://github.com/Ryuu3rs/AMR-Next/commit/24ecad15aee64df321ca226db666c957fba0fedd))
* update-check can get stuck at 'running' forever if the browser closes mid-check ([f3b0118](https://github.com/Ryuu3rs/AMR-Next/commit/f3b0118e824cf8be6cf5fad11884c47ed84e741d))
* update-check messaging bug + progress bar, reconcile UX, lossless duplicate merge ([9bccad2](https://github.com/Ryuu3rs/AMR-Next/commit/9bccad2ec2a30bc5f5f6d29aeeb764ce373725ce))
* use PAT for release-please so its pushes trigger CI ([9c7aaec](https://github.com/Ryuu3rs/AMR-Next/commit/9c7aaec4ad672d48b69aa457efee5955e30d827f))


### Performance Improvements

* chapter:adjacent cache-first, network only when stale ([8ee4398](https://github.com/Ryuu3rs/AMR-Next/commit/8ee43983d05ce6cd7acc402e2348cab81f6034b7))
* cover backfill runs cross-source concurrently, adds targeted single-title path ([6fc51b2](https://github.com/Ryuu3rs/AMR-Next/commit/6fc51b23e82802a5ac2381d19dce5642947638e2))
* index-scoped lookup in trackExternalChapter capture-error fallback ([2c6d06a](https://github.com/Ryuu3rs/AMR-Next/commit/2c6d06a44ab5906ee030cc948b6082003f64086d))
* reconcile Search-all sweep ~4-5x faster ([4d2a8da](https://github.com/Ryuu3rs/AMR-Next/commit/4d2a8da5d4b0e25e36ce0abe5d6be4fc3d54bc2d))
* share source-sdk response cache across per-operation clients ([0d7a348](https://github.com/Ryuu3rs/AMR-Next/commit/0d7a3481992f5c4d3501f8a0e3b2cf505f3b0ded))
* single-pass sourceTitleCounts, indexed library search ([60fb437](https://github.com/Ryuu3rs/AMR-Next/commit/60fb4373425c082696c637823fbb8316e5e46266))
* stop inlining covers as base64 data URIs, index chapters.url ([97bf4c2](https://github.com/Ryuu3rs/AMR-Next/commit/97bf4c2f98842a1fa2733d7c4400ffafadf64511))
* throttle reader progress reports to 1s trailing ([3a6c7d2](https://github.com/Ryuu3rs/AMR-Next/commit/3a6c7d2feab80837ec463df634d96d7e48daa6ab))

## [0.11.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.10.1...v0.11.0) (2026-07-14)


### Features

* add a source adaptor ([8ffa658](https://github.com/Ryuu3rs/AMR-Next/commit/8ffa658eb237da80e9e7659cc64fc26e44819854))


### Bug Fixes

* add missing playwright devDependency to browser-tests/runner ([8e7156b](https://github.com/Ryuu3rs/AMR-Next/commit/8e7156b56166355b513376b579014437ef5d354e))
* strip Svelte 5 $state proxies before sending import envelope over runtime messaging ([58db24c](https://github.com/Ryuu3rs/AMR-Next/commit/58db24c2fdc5b4eb44cf3739a6c361a814924234))
* tab-injection bot-block fallback captured the Cloudflare challenge page, not the real content ([e69d003](https://github.com/Ryuu3rs/AMR-Next/commit/e69d003139ef8b490de94b23833bb2a7d1b3d8ad))

## [0.10.1](https://github.com/Ryuu3rs/AMR-Next/compare/v0.10.0...v0.10.1) (2026-07-12)


### Bug Fixes

* manifest-policy test didn't detect VITE_COMMUNITY_API_ORIGIN when set as a build env var ([30ffb11](https://github.com/Ryuu3rs/AMR-Next/commit/30ffb11e2b67afa969730dc3655c2ed395934733))

## [0.10.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.9.10...v0.10.0) (2026-07-12)


### Features

* per-series webtoon view toggle, saved indicators, fix update-schedule dropdown ([5323f7d](https://github.com/Ryuu3rs/AMR-Next/commit/5323f7de5f522db99bcda713d5e1326dbeeb478a))


### Bug Fixes

* App.svelte UX polish - NSFW blur in Library, search grouping, filters, discoverability ([111ac20](https://github.com/Ryuu3rs/AMR-Next/commit/111ac20bc2ef7054605398d325c60eb54682059d))
* audit-driven correctness fixes across UI, background, and adapters ([e30e97d](https://github.com/Ryuu3rs/AMR-Next/commit/e30e97d94931699f7db7de7d5aaf8d7e288b21e0))
* cover-loading reliability - real extraction, madara lazy-load attribute order, resolveCover ([17ec8ee](https://github.com/Ryuu3rs/AMR-Next/commit/17ec8ee8344fa3c6f9d8ff5991ae591fe0655515))
* export/import schema missing onHold, readingDirection, pageFit ([6e687c0](https://github.com/Ryuu3rs/AMR-Next/commit/6e687c0cec2bae719a74abe76c91599e237e2bf3))
* flaky checkUpdates concurrency test - poll for mock call instead of fixed tick ([dba1700](https://github.com/Ryuu3rs/AMR-Next/commit/dba1700e16a4cfdea28e85b718b13da4ef498d67))
* prefer-const lint error in community sync test, drop dead eslint-disable directives ([68367cf](https://github.com/Ryuu3rs/AMR-Next/commit/68367cf2a6f1cd2f5610f6c463819a665df333b4))
* reader bookmark reactivity, chapter counter, CBZ export, community auto-register, tighter search, source health accuracy ([9f5dcac](https://github.com/Ryuu3rs/AMR-Next/commit/9f5dcacfff995f55f40bdbf7eb656bb0bc003b81))
* repair release-please state and harden the release pipeline ([c007be6](https://github.com/Ryuu3rs/AMR-Next/commit/c007be661915edc208d52b0ba708691a3fa4807a))
* retire three sources, all confirmed dead ([339b6db](https://github.com/Ryuu3rs/AMR-Next/commit/339b6db3c89159ffd40ceffb84a633b45e91ad43))
* suppress zod eval-probe CSP violation in MV3 background context ([4c45284](https://github.com/Ryuu3rs/AMR-Next/commit/4c452848fd4920d71639963a90da760791700a88))
* unblock CI - 6 pre-existing typecheck errors + 2 stale test assertions ([44e9aab](https://github.com/Ryuu3rs/AMR-Next/commit/44e9aab979e9c888a98698473e741e3f478c37b8))
* covers + tracking, reader header collapse, search, alt-title search, UX polish ([ee5defa](https://github.com/Ryuu3rs/AMR-Next/commit/ee5defa93ea3442afe3fc8b9215270eb8169d838))

## [0.9.1](https://github.com/Ryuu3rs/AMR-Next/compare/v0.9.0...v0.9.1) (2026-07-04)


### Bug Fixes

* 3 migration bugs - source alias, manual URL form, import read progress ([a9c0eb9](https://github.com/Ryuu3rs/AMR-Next/commit/a9c0eb92c2924726d19a2df565f45bfeb0b6768b))
* sync package-lock.json with community-server workspace ([fa4ad70](https://github.com/Ryuu3rs/AMR-Next/commit/fa4ad704e79192ff22feacfa4f896eaad790dd7d))

## [0.9.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.8.3...v0.9.0) (2026-07-03)


### Features

* add 5 Madara sources, fix legacy import aliases, cap search timeout at 6s ([9ca1c1c](https://github.com/Ryuu3rs/AMR-Next/commit/9ca1c1cf64e72952d20ec16363a973a5b15af865))
* add capabilities override to MadaraConfig, re-enable a source as sidebar-only ([0ff96d8](https://github.com/Ryuu3rs/AMR-Next/commit/0ff96d8ed733083bcb6c6e7952ffafe314a6afb4))
* add two source adapters ([3a4c6b4](https://github.com/Ryuu3rs/AMR-Next/commit/3a4c6b4d7816f2ad18f0350df60e6e17e90d9850))
* add a Madara source ([1d487eb](https://github.com/Ryuu3rs/AMR-Next/commit/1d487ebe7edf179aa03b1b94d709ba6fb4e025a9))
* stream search results per-source as each adapter settles ([6147ace](https://github.com/Ryuu3rs/AMR-Next/commit/6147ace7e5eba283cd699dcbeda65552d0d7eb48))


### Bug Fixes

* 3 bugs - delay on failed updates, CDN fallback, madara capability guard ([2504234](https://github.com/Ryuu3rs/AMR-Next/commit/25042345391526123a7fa5ab2e364f36952b0d69))
* 6 bugs + retire 12 dead sources + add retirement workflow doc ([d909404](https://github.com/Ryuu3rs/AMR-Next/commit/d9094047cd1c4d377ff84549863a5c140bb0815b))
* allow library:switch with 0 chapters for sidebar-only sources ([3cf0f43](https://github.com/Ryuu3rs/AMR-Next/commit/3cf0f43b916e10aaae0b27a58bd9fbd8d150f0f0))
* bump Firefox strict_min_version to 142 for data_collection_permissions support, add sign:firefox script ([97f4b72](https://github.com/Ryuu3rs/AMR-Next/commit/97f4b72ed6d37090b550f15b624a42da2a3c3ddb))
* change gecko ID to all-mangas-reader-2@ryuu3rs.dev (original ID taken on AMO) ([ef057ca](https://github.com/Ryuu3rs/AMR-Next/commit/ef057ca398b85f1c33cc787adf1a4f99602f5693))
* clear import banner on resolve, add Find Better Sources bulk scan, fix update rate limiting ([c2be80b](https://github.com/Ryuu3rs/AMR-Next/commit/c2be80ba23d23c0f64223ba4e024b8fef2ff16c6))
* community stats not showing after registration - fetch leaderboard even with no new chapters, add Sync Now button, refresh profile post-register ([9d6fedd](https://github.com/Ryuu3rs/AMR-Next/commit/9d6fedda702235b4f809828e7ada4f2b0dde0a99))
* eliminate Function() and innerHTML from AMO-submitted bundle ([765c252](https://github.com/Ryuu3rs/AMR-Next/commit/765c2529bed5985d3b02d84a1de045bbd6221892))
* set mangaPath=series for a source (uses /series/ not /manga/) ([948ec22](https://github.com/Ryuu3rs/AMR-Next/commit/948ec22ae259c5f33c0737c914859c8bacbba618))
* update gecko ID to amr-next@ryuu3rs.dev ([3bd8e97](https://github.com/Ryuu3rs/AMR-Next/commit/3bd8e97703f3f85aaeb5694cfbd96a3e501cd269))

## [0.8.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.7.1...v0.8.0) (2026-06-28)


### Features

* add clear library and clear history options to Settings ([5a07831](https://github.com/Ryuu3rs/AMR-Next/commit/5a07831d9898f7ab4f8255c6d4100d7c9db3395d))
* add an adapter with on-page panel support ([f8421b2](https://github.com/Ryuu3rs/AMR-Next/commit/f8421b2959c761b5c8e0d0250c2f481d3e6acb9d))
* add a source, fix reconcile SW timeout, add search-all ([72fafa3](https://github.com/Ryuu3rs/AMR-Next/commit/72fafa3bc6c1e5a39f3680c84a2b1baa7f140c81))
* add an adapter and fix legacy import for 92 webtoon titles ([b741c68](https://github.com/Ryuu3rs/AMR-Next/commit/b741c6814c589d2367a7cb194799203d8afd7734))
* history clickable rows, reader chapter dropdown, bug fixes ([abc49c0](https://github.com/Ryuu3rs/AMR-Next/commit/abc49c037e4728c25e0f90116011627e2b859736))
* import reconcile progress bar, 3x concurrency, auto-link, stop button ([197472f](https://github.com/Ryuu3rs/AMR-Next/commit/197472f9fae44aeaf132980773b113be44b14f7d))
* updates page grouped accordion with nested chapters ([966eb07](https://github.com/Ryuu3rs/AMR-Next/commit/966eb07dd99d3572c298da8dac5bfe0135ff3847))


### Bug Fixes

* add root route to community API ([7a3fc9f](https://github.com/Ryuu3rs/AMR-Next/commit/7a3fc9f021864b08311abb7cc59c8e00a726b7ad))
* import conflict dialog shows error inline and stays visible during processing; add genres to export schema ([412bf97](https://github.com/Ryuu3rs/AMR-Next/commit/412bf9791c9acc170685b238a95991e39eaa55d5))
* map legacy AMR domain aliases in import so old library entries resolve correctly ([acf492c](https://github.com/Ryuu3rs/AMR-Next/commit/acf492cfcd0102d18fafee724baaa883e8471c42))
* reconcile title matching uses word-overlap for alternate translations ([5351bc4](https://github.com/Ryuu3rs/AMR-Next/commit/5351bc406af26afaccb37551390d2d2d597b1636))
* tabs.onUpdated URL filter Chrome-only (Firefox supports it, Chrome does not) ([6980bc3](https://github.com/Ryuu3rs/AMR-Next/commit/6980bc380af5a39a04f393fa0c9f6d3b8a450c9c))
* chapter images via tab render and a referer rule ([24c67d6](https://github.com/Ryuu3rs/AMR-Next/commit/24c67d699148ca170ed40cfa6999caeafd4c80a6))

## [0.6.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.5.0...v0.6.0) (2026-06-18)


### Features

* add an adapter and fix reader image fallback ([e17daea](https://github.com/Ryuu3rs/AMR-Next/commit/e17daea57cf57108c4bc677b4e0cdb4db8790899))
* add ephemeral New/Updated badges to library cards (24h auto-expire) ([a7cccaa](https://github.com/Ryuu3rs/AMR-Next/commit/a7cccaa684f32010ffb5882d1d1d30e49470bcbd))
* add a domain to a source adapter registry ([a0b764e](https://github.com/Ryuu3rs/AMR-Next/commit/a0b764e92b0b0d6e92c11d274c036b3ae1692bc1))
* add an adapter and Madara config rows for user import sources ([128e695](https://github.com/Ryuu3rs/AMR-Next/commit/128e6955656da77476af9991f8f34011fe8fabb4))
* add a source adapter ([5644be6](https://github.com/Ryuu3rs/AMR-Next/commit/5644be6f633ad8a05e0747701672619aeee32f6c))
* add an adapter with ULID-based series/chapter routing ([506a96e](https://github.com/Ryuu3rs/AMR-Next/commit/506a96e7d3a73241ea1bdecdff3c50ec25eac286))
* cache cover images in IndexedDB to avoid repeated network fetches ([66370ea](https://github.com/Ryuu3rs/AMR-Next/commit/66370eafd4fc4f620c92dd9897eb11cec8d83741))
* in-extension update check banner and fix raw fetch in getMangaChapters ([509863f](https://github.com/Ryuu3rs/AMR-Next/commit/509863f5ed312bb3d3441fa07fdbb67896f9d4d5))
* migrate old AMR export format on import ([3071b43](https://github.com/Ryuu3rs/AMR-Next/commit/3071b431990f92ce8875a568950ed18028baf568))
* move all source origins to required host_permissions - no manual grant needed ([eca6ac6](https://github.com/Ryuu3rs/AMR-Next/commit/eca6ac64c20d5d707c2bf2f5342e650446c09def))
* post-import reconciliation for dead sources ([d2b934d](https://github.com/Ryuu3rs/AMR-Next/commit/d2b934d2c7cc9f09b10c40f7c6f5487fa635a9e2))
* support legacy imports with optional tables ([f75f0f9](https://github.com/Ryuu3rs/AMR-Next/commit/f75f0f91ff71563cb2c052e30bfd11d8dfaabc0a))
* tab injection fallback for bot-blocked chapter fetches (403/502/503) ([5bb67a6](https://github.com/Ryuu3rs/AMR-Next/commit/5bb67a6bec8748dcc477e97882032aaec11d4f94))
* unify poster menu to detail modal and add manual tracking controls ([3dc72f9](https://github.com/Ryuu3rs/AMR-Next/commit/3dc72f9523d920f52990b7e4d9824a928cd6ef22))


### Bug Fixes

* image key is 'image' not 'url', decode &raquo; and other named entities ([e2a024d](https://github.com/Ryuu3rs/AMR-Next/commit/e2a024dee42718d8c6efbea9b417ce86edd9caa4))
* include URL in unsupported-chapter error and relax madara trailing-slash ([f69f890](https://github.com/Ryuu3rs/AMR-Next/commit/f69f890003af5de29406b692036ee841d0ddc3df))
* loop cover backfill until all missing covers are processed ([dbd1930](https://github.com/Ryuu3rs/AMR-Next/commit/dbd19307e0bbf1f827a92c644ce97af9d9a0fff1))
* chapter images missing - ?style=list and src-first attr priority ([006420b](https://github.com/Ryuu3rs/AMR-Next/commit/006420b4f482e3c35a0e2cae657c648ad1c18b27))
* move poster menu panel outside overflow:hidden wrap so it renders over the card ([6b5d811](https://github.com/Ryuu3rs/AMR-Next/commit/6b5d811d4ebdc50150f9064bc518c9fe8acde91c))
* paginate reconcile panel and auto-backfill covers after import ([8360807](https://github.com/Ryuu3rs/AMR-Next/commit/83608074339916776d867225d6784c6b4c24579c))
* remove leftover poster-confirm dead block after menu unification ([4eaf9cd](https://github.com/Ryuu3rs/AMR-Next/commit/4eaf9cd37b029ca2d1a7fbfcaf90fefca30cc368))
* rework detail modal layout - fix cover stretch, compact options, section dividers ([d619418](https://github.com/Ryuu3rs/AMR-Next/commit/d6194185758badb957c27676a6360231f281c503))
* **sources:** use centralized SOURCE_ORIGINS instead of hardcoding ([efe9ce5](https://github.com/Ryuu3rs/AMR-Next/commit/efe9ce5f1f04735e96ae12250e9409540397b6d1))
* state_unsafe_mutation in ImportReconcile and CSP eval from modulepreload polyfill ([999152a](https://github.com/Ryuu3rs/AMR-Next/commit/999152a9e031e88a8e0ceea1fe92b81f9f76af83))
* trim whitespace from img attribute values in madara extractor ([eafe938](https://github.com/Ryuu3rs/AMR-Next/commit/eafe938e6de72a9146d12fae2ae1edfe197438d4))
* use credentials omit for cross-origin fetches to avoid Firefox CORS enforcement ([d286c7a](https://github.com/Ryuu3rs/AMR-Next/commit/d286c7af49c10b3881cf04dd1c3584aca82517af))
* use https:// prefix for a source's origins so bounded request client allows fetches ([d877063](https://github.com/Ryuu3rs/AMR-Next/commit/d877063af0fd78651905c3ab43495b88146a7b31))
* wildcard origins crash request client and cover backfill loops forever ([b7fb093](https://github.com/Ryuu3rs/AMR-Next/commit/b7fb09376b1656cfb287eea0305dd62af054baf8))

## [0.5.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.4.0...v0.5.0) (2026-06-16)


### Features

* auto-add/track any opened chapter + cache covers as data URLs ([#54](https://github.com/Ryuu3rs/AMR-Next/issues/54)) ([50ecee6](https://github.com/Ryuu3rs/AMR-Next/commit/50ecee6d5a5cd768f985706b3c14bd771e430f79))
* library list view, grouped history + 6 features ([#55](https://github.com/Ryuu3rs/AMR-Next/issues/55)) ([e43c6ce](https://github.com/Ryuu3rs/AMR-Next/commit/e43c6ce8f1946641f22ec8963143c5e4646dac0c))
* **library:** NSFW flag with cover blur (F4) ([#38](https://github.com/Ryuu3rs/AMR-Next/issues/38)) ([c4d71bb](https://github.com/Ryuu3rs/AMR-Next/commit/c4d71bb1d1d21f3e55fc8a48891669b4e4eabdee))
* manga tags with source suggestions, tag manager, palette + more ([#56](https://github.com/Ryuu3rs/AMR-Next/issues/56)) ([5ec459f](https://github.com/Ryuu3rs/AMR-Next/commit/5ec459f405c90db872b61a5c7e511fbeb281f9d9))
* **mobile:** responsive layout for phones + Android docs (G14) ([#43](https://github.com/Ryuu3rs/AMR-Next/issues/43)) ([e8b889a](https://github.com/Ryuu3rs/AMR-Next/commit/e8b889ac49d3a4b3c2a9eb5e5b7687bdafd4e6f0))
* **reader:** keyboard-shortcut help overlay (E2) ([#47](https://github.com/Ryuu3rs/AMR-Next/issues/47)) ([5fa2182](https://github.com/Ryuu3rs/AMR-Next/commit/5fa21827ce8fb56c2c156bae48561f2c37f138f7))
* **reader:** offline chapter downloads (A9) ([#44](https://github.com/Ryuu3rs/AMR-Next/issues/44)) ([f502bd8](https://github.com/Ryuu3rs/AMR-Next/commit/f502bd8d34e8de18d88ecab39ac5ca1aeae8bf6a))
* **reader:** prev/next chapter navigation + mark-read-and-next (A7, A8) ([#36](https://github.com/Ryuu3rs/AMR-Next/issues/36)) ([9d2bc62](https://github.com/Ryuu3rs/AMR-Next/commit/9d2bc627121cfe963f6d12c9f9c4dd03f29adfc1))
* **reader:** read-on-site fallback that still tracks progress ([#53](https://github.com/Ryuu3rs/AMR-Next/issues/53)) ([f62ace8](https://github.com/Ryuu3rs/AMR-Next/commit/f62ace8357a5b2a463d1ee800d442fd1f62b505f))
* **reader:** remember reading mode per title (A10) ([#41](https://github.com/Ryuu3rs/AMR-Next/issues/41)) ([df1f0a0](https://github.com/Ryuu3rs/AMR-Next/commit/df1f0a0c58a3c6800060066dd129d6601456133a))
* **reader:** zoom + fullscreen + immersive mode (A5, A6) ([#40](https://github.com/Ryuu3rs/AMR-Next/issues/40)) ([4c70f49](https://github.com/Ryuu3rs/AMR-Next/commit/4c70f496a79f6b91d521b7e4b8ac9004ff5c060f))
* **sources:** 5 more probe-green sites as config rows ([#48](https://github.com/Ryuu3rs/AMR-Next/issues/48)) ([c227744](https://github.com/Ryuu3rs/AMR-Next/commit/c227744e98ff242ad8f74d71e758a33bd494e6a9))
* **sources:** a source adapter (2 sites) + multi-language preference (C3, C6) ([#42](https://github.com/Ryuu3rs/AMR-Next/issues/42)) ([399e69e](https://github.com/Ryuu3rs/AMR-Next/commit/399e69e9ed863f4e079a8cb6284cd8783aa966f7))
* **stats:** data-driven achievements (B7) ([#49](https://github.com/Ryuu3rs/AMR-Next/issues/49)) ([b80e38b](https://github.com/Ryuu3rs/AMR-Next/commit/b80e38b6e3f51ca4f39a0e115cb8f9731136e572))
* **ux:** covers, global search, mirror fallback, download resiliency + UI polish ([#50](https://github.com/Ryuu3rs/AMR-Next/issues/50)) ([3fb2c4f](https://github.com/Ryuu3rs/AMR-Next/commit/3fb2c4ffc6b124fc4166798efa1274b871043b4b))


### Bug Fixes

* **popup:** detect all supported sources, drop stale copy ([#39](https://github.com/Ryuu3rs/AMR-Next/issues/39)) ([465e01b](https://github.com/Ryuu3rs/AMR-Next/commit/465e01b726dde282edc0b2021204e0d3233b02d3))
* **sources:** reject nav-junk in search + give sample data real covers ([#51](https://github.com/Ryuu3rs/AMR-Next/issues/51)) ([8570176](https://github.com/Ryuu3rs/AMR-Next/commit/857017601221936cb7efd03b94f16e55a08d8331))
* **ux:** bundle sample covers, move search to Home, source ping dots, drop Cypher Scans ([#52](https://github.com/Ryuu3rs/AMR-Next/issues/52)) ([4866193](https://github.com/Ryuu3rs/AMR-Next/commit/4866193312586a012a22a7fdcc9b9fee6c639dc1))


### Performance Improvements

* **source-sdk:** coalesce concurrent identical GET requests (D3) ([#45](https://github.com/Ryuu3rs/AMR-Next/issues/45)) ([f8d0d3b](https://github.com/Ryuu3rs/AMR-Next/commit/f8d0d3bb8423d30b8f7575ed9b26b3f4dd3bb1a0))

## [0.4.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.3.0...v0.4.0) (2026-06-15)


### Features

* **app:** add Ko-fi support section + Discord mention ([#30](https://github.com/Ryuu3rs/AMR-Next/issues/30)) ([5585ed1](https://github.com/Ryuu3rs/AMR-Next/commit/5585ed14d75bc52ad4181fef39b546f865863036))
* **app:** dark/light/system theme (E1) ([#29](https://github.com/Ryuu3rs/AMR-Next/issues/29)) ([d252de8](https://github.com/Ryuu3rs/AMR-Next/commit/d252de83cb5881b6cc513761b6e04007c3ec1e3e))
* **app:** first-run onboarding card (E3) ([#31](https://github.com/Ryuu3rs/AMR-Next/issues/31)) ([121af18](https://github.com/Ryuu3rs/AMR-Next/commit/121af18098e2a8fc4757f525dd2d3987798098bf))
* **library:** bulk actions via select mode (F5) ([#22](https://github.com/Ryuu3rs/AMR-Next/issues/22)) ([4b34637](https://github.com/Ryuu3rs/AMR-Next/commit/4b34637944f9fccc76eb1e902121698f7d964488))
* **library:** categories + filtering (B2 / G10) ([#20](https://github.com/Ryuu3rs/AMR-Next/issues/20)) ([038fb81](https://github.com/Ryuu3rs/AMR-Next/commit/038fb816d55c41fd74bb1a8892df24e998e6ec62))
* **library:** check a title across all supported mirrors (G17) ([#24](https://github.com/Ryuu3rs/AMR-Next/issues/24)) ([518160f](https://github.com/Ryuu3rs/AMR-Next/commit/518160f7b407ebee0cad61c0c72529a54d93b167))
* **library:** duplicate detection + merge (F3) ([#23](https://github.com/Ryuu3rs/AMR-Next/issues/23)) ([743d1db](https://github.com/Ryuu3rs/AMR-Next/commit/743d1dbe48c24ab3292461688303c84b6d99c0af))
* **library:** one-click switch to another mirror (G8) ([#27](https://github.com/Ryuu3rs/AMR-Next/issues/27)) ([96a23c4](https://github.com/Ryuu3rs/AMR-Next/commit/96a23c47ae0e1f19efad30f255e4494da3b0b66f))
* **library:** re-link a title to a new source/mirror (G3) ([#21](https://github.com/Ryuu3rs/AMR-Next/issues/21)) ([5f20c1c](https://github.com/Ryuu3rs/AMR-Next/commit/5f20c1cd66e8342d0c79a5a7a658ebfe59f88cd4))
* **sources:** generic MangaStream/ts-theme adapter + 6 sites ([#25](https://github.com/Ryuu3rs/AMR-Next/issues/25)) ([c3c12e2](https://github.com/Ryuu3rs/AMR-Next/commit/c3c12e2ec2aeddb4a6dc80073e889811299f86b3))
* **stats:** daily reading goal (B6) ([#35](https://github.com/Ryuu3rs/AMR-Next/issues/35)) ([b8a51f8](https://github.com/Ryuu3rs/AMR-Next/commit/b8a51f88a33847df5fe396d9b69a9e36bd1e7966))
* **stats:** reading streaks + this-week stats (B5) ([#32](https://github.com/Ryuu3rs/AMR-Next/issues/32)) ([87bc533](https://github.com/Ryuu3rs/AMR-Next/commit/87bc533966cdca956f1f0280c736008b63acb416))


### Bug Fixes

* **ci:** build before test in check script so manifest test finds .output ([3d4682e](https://github.com/Ryuu3rs/AMR-Next/commit/3d4682e44bd1f5636a03c2921aaedab328dc8c81))

## [0.3.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.2.0...v0.3.0) (2026-06-15)


### Features

* **library:** add star rating for manga ([#5](https://github.com/Ryuu3rs/AMR-Next/issues/5)) ([787a0b9](https://github.com/Ryuu3rs/AMR-Next/commit/787a0b921731552ddb601d365314784ba223e9e5))
* **library:** domain-independent chapter-number tracking ([#7](https://github.com/Ryuu3rs/AMR-Next/issues/7)) ([1e10796](https://github.com/Ryuu3rs/AMR-Next/commit/1e10796b14292702f4d9313cd5ddd3f1cc209a0c))
* **library:** manga detail view (B1) ([#18](https://github.com/Ryuu3rs/AMR-Next/issues/18)) ([08ffd14](https://github.com/Ryuu3rs/AMR-Next/commit/08ffd146227741b6c050819cf61d8cefcf04878b))
* **library:** manual / "Do Not Scan" titles with hand-set chapter numbers ([#11](https://github.com/Ryuu3rs/AMR-Next/issues/11)) ([7d82343](https://github.com/Ryuu3rs/AMR-Next/commit/7d823436e35f29e4c480f13af3957425a8be68f6))
* **library:** open-in-browser + ctrl-click + recently-added/read sort ([#8](https://github.com/Ryuu3rs/AMR-Next/issues/8)) ([0a54363](https://github.com/Ryuu3rs/AMR-Next/commit/0a543633d81c7f8fdac5cad264fa0a57b94802d1))
* **library:** reading history view (B4) ([#17](https://github.com/Ryuu3rs/AMR-Next/issues/17)) ([7a8f777](https://github.com/Ryuu3rs/AMR-Next/commit/7a8f777cbe77c0919c576c79c0fe977f7d51691a))
* **library:** reliable cover system with backfill and fallback ([#10](https://github.com/Ryuu3rs/AMR-Next/issues/10)) ([038b25b](https://github.com/Ryuu3rs/AMR-Next/commit/038b25bfbdca64b274f3bb51ea14cab195a0cbf7))
* **reader:** add reading direction, page fit, page number, and preload settings ([#4](https://github.com/Ryuu3rs/AMR-Next/issues/4)) ([0d39332](https://github.com/Ryuu3rs/AMR-Next/commit/0d3933211dbb665c24ca5d0e76a4ce84de60a8bb))
* **sources:** chapter listing for the Madara family (C2) ([#14](https://github.com/Ryuu3rs/AMR-Next/issues/14)) ([f2271dd](https://github.com/Ryuu3rs/AMR-Next/commit/f2271dddd60b018e116655a71fb163f33afd08e6))
* **sources:** config-driven generic Madara adapter (C3) ([#9](https://github.com/Ryuu3rs/AMR-Next/issues/9)) ([4fcca87](https://github.com/Ryuu3rs/AMR-Next/commit/4fcca87013f7f5c8a40ed6203961aa94d1964f21))
* **sources:** multi-source search with latest-chapter (C1 + G7) ([#13](https://github.com/Ryuu3rs/AMR-Next/issues/13)) ([841735f](https://github.com/Ryuu3rs/AMR-Next/commit/841735f80cb99f883ffde3c58151ed51d8934a0f))
* **sync:** GitHub Gist sync for the library backup ([#12](https://github.com/Ryuu3rs/AMR-Next/issues/12)) ([bb4ac6f](https://github.com/Ryuu3rs/AMR-Next/commit/bb4ac6fa03edd558a822c85b68656e18672d732a))
* **tooling:** mirror anti-scrape probe + tracking-integrity backlog ([#6](https://github.com/Ryuu3rs/AMR-Next/issues/6)) ([1966e56](https://github.com/Ryuu3rs/AMR-Next/commit/1966e568f8a0922670dba42673b55d921b596b6e))
* **updates:** per-source refresh (G4) ([#15](https://github.com/Ryuu3rs/AMR-Next/issues/15)) ([e6ead28](https://github.com/Ryuu3rs/AMR-Next/commit/e6ead2846dedc3927a37c883b8b972848e557871))
* **updates:** surface update failures + adapter diagnostics (I7, D5, D6) ([#16](https://github.com/Ryuu3rs/AMR-Next/issues/16)) ([a81ef4e](https://github.com/Ryuu3rs/AMR-Next/commit/a81ef4e68812bce9c1d95b3e2e369212d04ab65d))


### Bug Fixes

* **ci:** exclude release-please CHANGELOG from prettier check ([34bdf2e](https://github.com/Ryuu3rs/AMR-Next/commit/34bdf2e51f738bc78201b1edfea272f7e0beea02))
* **ci:** sync extension manifest version with release-please bumps ([ed1e93d](https://github.com/Ryuu3rs/AMR-Next/commit/ed1e93d0b4f490caca1dc695aa8c766e9fd3981a))

## [0.2.0](https://github.com/Ryuu3rs/AMR-Next/compare/v0.1.0...v0.2.0) (2026-06-14)


### Features

* cross-browser extension rewrite (WXT + Svelte) with source adapters, reliability, and release automation ([#1](https://github.com/Ryuu3rs/AMR-Next/issues/1)) ([624a636](https://github.com/Ryuu3rs/AMR-Next/commit/624a6367639ad27dbc3453e3f970bade36645966))
* **lab:** add BatchTester and MirrorDiagnostics for mirror testing (8d422ca)
* **mirrors:** add disabledForSearch flag to disable search-only (ded0b1d)
* **ui:** add MangaHealth component for site status checking (625372a)
* **v4.0.1:** Quick category button & notification click fix (7991514)
* **v4.0.3:** Add manga by URL feature for Cloudflare-protected sites (d490d27)
* **v4.0.4:** Add a mirror (ced2a99)


### Bug Fixes

* app isn't fully initialized using firefox (6206bbc)
* calling map to undefined variable (95c2d57)
* can't enable gist without restarting browser (806b365)
* chapter list loading in reader and popup views (2399d0c)
* database persistence and Vue 3 Proxy serialization issues (aed45f2)
* database persistence, dashboard components, and infrastructure updates (2e0a2f7)
* image loading for a source and protocol-relative URLs (a3a5dc0)
* **mirrors:** add null checks to base classes to prevent crashes (08b529f)
* **mirrors:** fix a variable name typo (fe642e7)
* UI components and debug logging improvements (f74bd4e)


### Performance Improvements

* **reader:** centralize scroll handling with throttled event broadcasting (eca7928)
* **reader:** implement quick performance wins for scan lookup and state saves (c17fe0c)
* **reader:** memoize thumbnails and gate debug logs (e8aa153)

## Changelog

## Unreleased

- Preserved the pre-clean rewrite workspace.
- Reorganized previous implementations under `archive/`.
- Added the WXT and Svelte extension workspace.
- Added shared contracts, source SDK, source registry, and fixture packages.
- Changed distribution planning to GitHub Releases.
