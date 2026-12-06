// Recipe: employer-jobs
//
// Every open job at a list of employers, read live off each one's own careers site
// (Workday, iCIMS, Phenom, Taleo, Apploi, Greenhouse, Lever and more) and returned in ONE
// schema. Built for hiring feeds: a hospital system's nurse openings, a nursing-home
// chain's shifts. Nothing is cached: each call reads the sites at that moment, and every
// job carries `fetchedAt`.
//
// Input (the `input` global). Only `employers` is required:
//   employers   string[]  required — each one is an employer from the directory below,
//                         written as its name and state ("Houston Methodist (TX)"; the bare
//                         name works too), or any careers-site link or domain
//                         ("https://ehccareers-emory.icims.com/jobs/search"). A name that is
//                         not in the directory is looked up by name, and the result says so
//   query       string?   keep jobs whose title or department has every word, e.g. "nurse"
//   location    string?   keep jobs whose location text contains this, e.g. "Atlanta"
//   details     boolean?  also read each job's own page to fill a blank posted date,
//                         job type and hours. Slower; capped at 100 jobs per employer
//   list        boolean?  return the directory instead of reading any site. Narrow it
//                         with `search` (words in the name, a state code works: "GA") and
//                         `page` (50 a page)
//
// Run it through the recipe endpoint:
//   POST https://api.bowmark.ai/v1/recipes/employer-jobs
//   { "employers": ["Houston Methodist", "Emory Healthcare"], "query": "nurse" }
//
// What comes back:
//   jobs       one row per open job:
//              { employer, ats, id, title, location, city, state, department, shift[],
//                employmentType, postedAt, payMin, payMax, payPeriod, payCurrency,
//                applyUrl, requiresAccountToApply, fetchedAt }. Pay is only what the
//                employer posted on its board; the job-pay recipe looks up the rest
//   employers  one row per employer you asked about, including the ones that failed:
//              { employer, ok, ats, boardUrl, total, returned, seconds, error, warnings }
//   warnings   everything that made the answer less than whole, named by employer

// The directory: employers whose careers site has been read end to end. `apploi` rows are
// nursing-home operators that post on Apploi under their own name.
const DIRECTORY = [
  { name: "Emory Healthcare", state: "GA", url: "https://ehccareers-emory.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "Piedmont Healthcare", state: "GA", url: "https://careers-piedmont.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "Wellstar Health System", state: "GA", url: "wellstar.org", verified: "2026-12-03" },
  { name: "Mayo Clinic Florida", state: "FL", url: "https://fa-euwp-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Nemours Children's Health", state: "FL", url: "https://epyz.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "TriHealth", state: "OH", url: "https://fa-evly-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "UC Health", state: "OH", url: "https://eswt.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Inova Health System", state: "VA", url: "https://elar.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Loma Linda University Health", state: "CA", url: "https://egln.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Cottage Health", state: "CA", url: "https://eglz.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Mount Sinai Health System", state: "NY", url: "https://ejis.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "Northside Hospital", state: "GA", url: "https://careers-northside.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "Children's Healthcare of Atlanta", state: "GA", url: "choa.org", verified: "2026-12-03" },
  { name: "Northeast Georgia Health System", state: "GA", url: "https://nghs.wd1.myworkdayjobs.com/External", verified: "2026-12-03" },
  { name: "Grady Health System", state: "GA", url: "https://careers.gradyhealth.org/us/en", verified: "2026-12-03" },
  { name: "Phoebe Putney Health System", state: "GA", url: "https://phoebehealth.wd503.myworkdayjobs.com/phoebehealth", verified: "2026-12-03" },
  { name: "Harborview Health Systems", state: "GA", apploi: { state: "Georgia", employer: "Harborview" }, verified: "2026-12-03" },
  { name: "Shepherd Center", state: "GA", url: "https://shepherd.wd5.myworkdayjobs.com/ShepherdCenter", verified: "2026-12-03" },
  { name: "Houston Methodist", state: "TX", url: "https://houstonmethodist.wd12.myworkdayjobs.com/GTI", verified: "2026-12-03" },
  { name: "Memorial Hermann", state: "TX", url: "https://memorialhermann.wd5.myworkdayjobs.com/External", verified: "2026-12-03" },
  { name: "Baylor Scott & White Health", state: "TX", url: "bswhealth.com", verified: "2026-12-03" },
  { name: "Texas Health Resources", state: "TX", url: "https://texashealth.taleo.net/careersection/ex3/jobsearch.ftl", verified: "2026-12-03" },
  { name: "UT Southwestern Medical Center", state: "TX", url: "utsouthwestern.edu", verified: "2026-12-03" },
  { name: "Methodist Health System", state: "TX", url: "https://methodisthealthsystem.wd1.myworkdayjobs.com/MHS_Careers", verified: "2026-12-03" },
  { name: "Cook Children's", state: "TX", url: "https://cookchildrens.wd1.myworkdayjobs.com/Cook_Childrens_Careers", verified: "2026-12-03" },
  { name: "Driscoll Children's Hospital", state: "TX", url: "https://driscoll.wd1.myworkdayjobs.com/DHS", verified: "2026-12-03" },
  { name: "UMC Health System", state: "TX", url: "https://umchealthsystem.wd1.myworkdayjobs.com/External", verified: "2026-12-03" },
  { name: "Hendrick Health", state: "TX", url: "https://careers.hendrickhealth.org/us/en", verified: "2026-12-03" },
  { name: "Avir Health Group", state: "TX", apploi: { state: "Texas", employer: "Avir" }, verified: "2026-12-03" },
  { name: "Tanner Health System", state: "GA", url: "https://careers.tanner.org/careers-home", verified: "2026-12-03" },
  { name: "WakeMed", state: "NC", url: "https://jobs.wakemed.org/careers-home", verified: "2026-12-03" },
  { name: "UC Irvine Health", state: "CA", url: "https://jobs.uci.edu/careers-home", verified: "2026-12-03" },
  { name: "Jackson Health System", state: "FL", url: "https://jobs.jacksonhealth.org/us/en", verified: "2026-12-03" },
  { name: "Memorial Healthcare System", state: "FL", url: "https://memorialhealthcare.wd1.myworkdayjobs.com/MHS_Careers", verified: "2026-12-03" },
  { name: "Halifax Health", state: "FL", url: "https://halifaxhealth.wd12.myworkdayjobs.com/HalifaxHealth", verified: "2026-12-03" },
  { name: "Tampa General Hospital", state: "FL", url: "https://tgh.taleo.net/careersection/ex/jobsearch.ftl", verified: "2026-12-03" },
  { name: "Baptist Health Jacksonville", state: "FL", url: "https://baptistjax.wd1.myworkdayjobs.com/External_Careers", verified: "2026-12-03" },
  { name: "Moffitt Cancer Center", state: "FL", url: "https://moffitt.wd108.myworkdayjobs.com/Moffitt", verified: "2026-12-03" },
  { name: "Sarasota Memorial Health Care System", state: "FL", url: "https://careers.smh.com/careers-home/jobs", verified: "2026-12-03" },
  { name: "UF Health", state: "FL", url: "https://jobs.ufhealth.org/careers-home/jobs", verified: "2026-12-03" },
  { name: "UHealth - University of Miami Health System", state: "FL", url: "https://umiami.wd1.myworkdayjobs.com/UMCareerStaff", verified: "2026-12-04" },
  { name: "Mount Sinai Medical Center (Miami Beach)", state: "FL", url: "https://msmc.wd12.myworkdayjobs.com/msmc_careers", verified: "2026-12-04" },
  { name: "Keck Medicine of USC", state: "CA", url: "https://usc.wd5.myworkdayjobs.com/ExternalKeckUSCCareers", verified: "2026-12-04" },
  { name: "Eisenhower Health", state: "CA", url: "https://eisenhower.wd1.myworkdayjobs.com/eisenhower_careers", verified: "2026-12-04" },
  { name: "Palomar Health", state: "CA", url: "https://palomarhealth.wd5.myworkdayjobs.com/PH", verified: "2026-12-04" },
  { name: "Marshall Medical Center", state: "CA", url: "https://marshallmedical.wd1.myworkdayjobs.com/MMC", verified: "2026-12-04" },
  { name: "Cleveland Clinic", state: "OH", url: "https://ccf.wd1.myworkdayjobs.com/ClevelandClinicCareers", verified: "2026-12-04" },
  { name: "Mercy Health (Ohio)", state: "OH", url: "https://easyservice.wd5.myworkdayjobs.com/MercyHealthCareers", verified: "2026-12-04" },
  { name: "Orlando Health", state: "FL", url: "https://careers.orlandohealth.com/careers-home/jobs", verified: "2026-12-03" },
  { name: "AdventHealth", state: "FL", url: "https://adventhealth.wd12.myworkdayjobs.com/AH_External_Career_Site", verified: "2026-12-04" },
  { name: "Garnet Health", state: "NY", url: "https://careers.garnethealth.org/careers-home/jobs", verified: "2026-12-03" },
  { name: "Bassett Healthcare Network", state: "NY", url: "https://jobs.bassett.org/careers-home/jobs", verified: "2026-12-03" },
  { name: "University Hospitals", state: "OH", url: "https://uhhospitals.taleo.net/careersection/2/jobsearch.ftl", verified: "2026-12-03" },
  { name: "Nationwide Children's Hospital", state: "OH", url: "https://nationwidechildrens.wd5.myworkdayjobs.com/NCHCareers", verified: "2026-12-03" },
  { name: "Cincinnati Children's", state: "OH", url: "https://jobs.cincinnatichildrens.org/us/en", verified: "2026-12-03" },
  { name: "Ohio State Wexner Medical Center", state: "OH", url: "https://osu.wd1.myworkdayjobs.com/OSUCareers", verified: "2026-12-03" },
  { name: "Kettering Health", state: "OH", url: "https://careers-ketteringhealth.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "ProMedica", state: "OH", url: "https://promedica.wd12.myworkdayjobs.com/External_Careers", verified: "2026-12-03" },
  { name: "Duke Health", state: "NC", url: "https://careers.dukehealth.org/us/en", verified: "2026-12-03" },
  { name: "Cone Health", state: "NC", url: "https://careers.conehealth.com/us/en", verified: "2026-12-03" },
  { name: "ECU Health", state: "NC", url: "https://careers.ecuhealth.org/us/en", verified: "2026-12-03" },
  { name: "Cape Fear Valley Health", state: "NC", url: "https://capefearvalley.wd1.myworkdayjobs.com/CFV", verified: "2026-12-03" },
  { name: "Geisinger", state: "PA", url: "https://geisinger.wd5.myworkdayjobs.com/GeisingerExternal", verified: "2026-12-03" },
  { name: "Children's Hospital of Philadelphia", state: "PA", url: "https://careers.chop.edu/us/en", verified: "2026-12-03" },
  { name: "Lehigh Valley Health Network", state: "PA", url: "https://lvhn.wd1.myworkdayjobs.com/Lvhn", verified: "2026-12-03" },
  { name: "VCU Health", state: "VA", url: "https://careers.vcuhealth.org/us/en", verified: "2026-12-03" },
  { name: "UVA Health", state: "VA", url: "https://careers.uvahealth.org/us/en", verified: "2026-12-03" },
  { name: "Carilion Clinic", state: "VA", url: "https://jobs.carilionclinic.org/us/en", verified: "2026-12-03" },
  { name: "Sutter Health", state: "CA", url: "https://jobs.sutterhealth.org/us/en", verified: "2026-12-03" },
  { name: "Sharp HealthCare", state: "CA", url: "https://sharp.wd1.myworkdayjobs.com/External", verified: "2026-12-03" },
  { name: "Stanford Health Care", state: "CA", url: "https://careers.stanfordhealthcare.org/us/en", verified: "2026-12-03" },
  { name: "MemorialCare", state: "CA", url: "https://careers-memorialcare.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "John Muir Health", state: "CA", url: "https://jmh.wd5.myworkdayjobs.com/JohnMuirHealthCareers", verified: "2026-12-03" },
  { name: "Valley Children's", state: "CA", url: "https://valleychildrens.wd12.myworkdayjobs.com/VCH_External", verified: "2026-12-03" },
  { name: "NewYork-Presbyterian", state: "NY", url: "https://careers.nyp.org/us/en", verified: "2026-12-03" },
  { name: "Memorial Sloan Kettering Cancer Center", state: "NY", url: "https://msk.wd108.myworkdayjobs.com/MSKCC_Careers_Primary", verified: "2026-12-03" },
  { name: "Hospital for Special Surgery", state: "NY", url: "https://hss.wd1.myworkdayjobs.com/HSS_Careers", verified: "2026-12-03" },
  { name: "University of Rochester Medical Center", state: "NY", url: "https://rochester.wd5.myworkdayjobs.com/UR_Staff", verified: "2026-12-03" },
  { name: "OhioHealth", state: "OH", url: "https://ohiohealth.wd5.myworkdayjobs.com/OhioHealthJobs", verified: "2026-12-03" },
  { name: "Riverside Health System", state: "VA", url: "https://rivhs.wd1.myworkdayjobs.com/Non-ProviderRHS", verified: "2026-12-03" },
  { name: "Rochester Regional Health", state: "NY", url: "https://rrhs.wd5.myworkdayjobs.com/RRH", verified: "2026-12-03" },
  { name: "FirstHealth of the Carolinas", state: "NC", url: "https://employees-firsthealth.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "Texas Children's Hospital", state: "TX", url: "https://eohh.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "UT Health San Antonio", state: "TX", url: "https://fa-eomf-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-03" },
  { name: "University Medical Center of El Paso", state: "TX", url: "https://umcelpasocareers.hctsportals.com/jobs/search", verified: "2026-12-03" },
  { name: "BronxCare Health System", state: "NY", url: "https://careers-bronxcare.icims.com/jobs/search", verified: "2026-12-03" },
  { name: "UT Health East Texas", state: "TX", url: "https://jobs.ardenthealth.com/careers-home/jobs?brand=UT%20Health%20East%20Texas", verified: "2026-12-04" },
  { name: "BSA Health System", state: "TX", url: "https://jobs.ardenthealth.com/careers-home/jobs?brand=BSA%20Health%20System", verified: "2026-12-04" },
  { name: "Parkland Health", state: "TX", url: "https://parklandhospital.wd12.myworkdayjobs.com/Parkland_Careers", verified: "2026-12-04" },
  { name: "Houston Healthcare", state: "GA", url: "https://hhc.wd5.myworkdayjobs.com/HHC", verified: "2026-12-04" },
  { name: "St. Luke's University Health Network", state: "PA", url: "https://sluhn.wd1.myworkdayjobs.com/Nursing-Recruiting", verified: "2026-12-04" },
  { name: "Jefferson Health", state: "PA", url: "https://jeffersonhealth.wd5.myworkdayjobs.com/ThomasJeffersonExternal", verified: "2026-12-04" },
  { name: "Sentara Health", state: "VA", url: "https://sentara.wd1.myworkdayjobs.com/SCS", verified: "2026-12-04" },
  { name: "Montefiore Health System", state: "NY", url: "https://montefiore.wd12.myworkdayjobs.com/MMC", verified: "2026-12-04" },
  { name: "Enloe Health", state: "CA", url: "https://enloe.wd12.myworkdayjobs.com/EnloeHealth", verified: "2026-12-04" },
  { name: "Kaweah Health", state: "CA", url: "https://kaweahhealth.wd1.myworkdayjobs.com/Careers", verified: "2026-12-04" },
  { name: "Lompoc Valley Medical Center", state: "CA", url: "https://pm.healthcaresource.com/CS/lompocvmc", verified: "2026-12-04" },
  { name: "San Antonio Regional Hospital", state: "CA", url: "https://careers-sarh.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Adventist Health", state: "CA", url: "https://ecvz.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Cedars-Sinai", state: "CA", url: "https://hdkk.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Kaiser Permanente", state: "CA", url: "https://www.kaiserpermanentejobs.org/search-jobs", verified: "2026-12-04" },
  { name: "Huntington Health", state: "CA", url: "https://huntingtonhospital.wd5.myworkdayjobs.com/HuntingtonHospitalCareers", verified: "2026-12-04" },
  { name: "Community Medical Centers", state: "CA", url: "https://careers-communitymedical.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Albany Medical Center", state: "NY", url: "https://albanymed.wd5.myworkdayjobs.com/Albany_Med", verified: "2026-12-04" },
  { name: "Dayton Children's Hospital", state: "OH", url: "https://daytonchildrens.wd1.myworkdayjobs.com/dayton_childrens_career_site", verified: "2026-12-04" },
  { name: "Wyandot Memorial Hospital", state: "OH", url: "https://wyandotmemorial.wd1.myworkdayjobs.com/WMH_Careers", verified: "2026-12-04" },
  { name: "Akron Children's Hospital", state: "OH", url: "https://careers.akronchildrens.org/search-jobs", verified: "2026-12-04" },
  { name: "Wood County Hospital", state: "OH", url: "https://woodcountyhospital.wd503.myworkdayjobs.com/jobs", verified: "2026-12-04" },
  { name: "WellSpan Health", state: "PA", url: "https://fa-evzu-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Mount Nittany Health", state: "PA", url: "https://mnh-ibosjb.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/MountNittanyHealthCareers", verified: "2026-12-04" },
  { name: "Tower Health", state: "PA", url: "https://www.towercareers.org/careers-home/jobs", verified: "2026-12-04" },
  { name: "Scotland Health Care System", state: "NC", url: "https://aah.wd115.myworkdayjobs.com/Scotland-External", verified: "2026-12-04" },
  { name: "Richmond University Medical Center", state: "NY", url: "https://rumcsi.wd5.myworkdayjobs.com/RUMC", verified: "2026-12-04" },
  { name: "AHN Neighborhood Hospitals", state: "PA", url: "https://careers-ahnneighborhood.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Guthrie", state: "PA", url: "https://elfw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001", verified: "2026-12-04" },
  { name: "Centra Health", state: "VA", url: "https://ejid.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001", verified: "2026-12-04" },
  { name: "Valley Health", state: "VA", url: "https://valleyhealthlink.wd115.myworkdayjobs.com/valleyhealthcareers", verified: "2026-12-04" },
  { name: "Mary Washington Healthcare", state: "VA", url: "https://marywashingtonhealthcare.wd5.myworkdayjobs.com/Externalcareers", verified: "2026-12-04" },
  { name: "UVA Community Health", state: "VA", url: "https://fa-euzb-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "VHC Health", state: "VA", url: "https://careers-vhchealth.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Catawba Valley Health System", state: "NC", url: "https://fa-eveq-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "CarolinaEast Health System", state: "NC", url: "https://enpu.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001", verified: "2026-12-04" },
  { name: "Genesis HealthCare System", state: "OH", url: "https://genesishcs.wd1.myworkdayjobs.com/GenesisHCS", verified: "2026-12-04" },
  { name: "Adena Health", state: "OH", url: "https://eord.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001", verified: "2026-12-04" },
  { name: "The Christ Hospital Health Network", state: "OH", url: "https://fa-etxt-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_5", verified: "2026-12-04" },
  { name: "Hamilton Health Care System", state: "GA", url: "https://vitruvian.wd108.myworkdayjobs.com/vitruviancareers", verified: "2026-12-04" },
  { name: "United Regional Health Care System", state: "TX", url: "https://iaoxqy.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Baptist Neighborhood Hospital", state: "TX", url: "https://careers-baptistneighborhoodhospital.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Tallahassee Memorial HealthCare", state: "FL", url: "https://careers-tmh.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Nicklaus Children's Health System", state: "FL", url: "https://mch.taleo.net/careersection/2/jobsearch.ftl", verified: "2026-12-04" },
  { name: "Health First", state: "FL", url: "https://www.careers.hf.org/", verified: "2026-12-04" },
  { name: "Jupiter Medical Center", state: "FL", url: "https://jupitermed.wd1.myworkdayjobs.com/External", verified: "2026-12-04" },
  { name: "Baptist Health South Florida", state: "FL", url: "https://careers.baptisthealth.net/us/en", verified: "2026-12-04" },
  { name: "Broward Health", state: "FL", url: "https://careers.browardhealth.org/us/en", verified: "2026-12-04" },
  { name: "UCSF Health", state: "CA", url: "https://iazuqy.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Hoag", state: "CA", url: "https://iaucqy.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Northwell Health", state: "NY", url: "https://eppr.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_2", verified: "2026-12-04" },
  { name: "CaroMont Health", state: "NC", url: "https://pm.healthcaresource.com/CS/caromont", verified: "2026-12-04" },
  { name: "UNC Health Blue Ridge", state: "NC", url: "https://pm.healthcaresource.com/CS/blueridge", verified: "2026-12-04" },
  { name: "Randolph Health", state: "NC", url: "https://pm.healthcaresource.com/CS/randolph", verified: "2026-12-04" },
  { name: "Carteret Health Care", state: "NC", url: "https://pm.healthcaresource.com/CS/carteret", verified: "2026-12-04" },
  { name: "Upson Regional Medical Center", state: "GA", url: "https://pm.healthcaresource.com/CS/upson", verified: "2026-12-04" },
  { name: "Archbold Medical Center", state: "GA", url: "https://pm.healthcaresource.com/CS/archbold", verified: "2026-12-04" },
  { name: "St. Joseph's/Candler", state: "GA", url: "https://pm.healthcaresource.com/CS/sjchs", verified: "2026-12-04" },
  { name: "University Health (San Antonio)", state: "TX", url: "https://pm.healthcaresource.com/CS/universityhealthsystem", verified: "2026-12-04" },
  { name: "Shannon Health", state: "TX", url: "https://pm.healthcaresource.com/CS/shannonhealth", verified: "2026-12-04" },
  { name: "Lima Memorial Health System", state: "OH", url: "https://pm.healthcaresource.com/CS/limamemorial", verified: "2026-12-04" },
  { name: "Holzer Health System", state: "OH", url: "https://pm.healthcaresource.com/CS/holzer", verified: "2026-12-04" },
  { name: "Ashtabula County Medical Center", state: "OH", url: "https://pm.healthcaresource.com/CS/ashtabula", verified: "2026-12-04" },
  { name: "Aultman Hospital", state: "OH", url: "https://pm.healthcaresource.com/CS/aultman", verified: "2026-12-04" },
  { name: "Southwest General", state: "OH", url: "https://pm.healthcaresource.com/CS/southwestgeneral", verified: "2026-12-04" },
  { name: "Children's Hospital of The King's Daughters", state: "VA", url: "https://pm.healthcaresource.com/CS/kingsdaughters", verified: "2026-12-04" },
  { name: "Ballad Health", state: "VA", url: "https://www.balladhealth.org/careers", verified: "2026-12-04" },
  { name: "St. Clair Hospital", state: "PA", url: "https://pm.healthcaresource.com/CS/stclair", verified: "2026-12-04" },
  { name: "Casa Colina Hospital", state: "CA", url: "https://pm.healthcaresource.com/CS/casacolina", verified: "2026-12-05" },
  { name: "Jones Memorial Hospital", state: "NY", url: "https://pm.healthcaresource.com/CS/jonesmemorial", verified: "2026-12-05" },
  { name: "Ellis Medicine", state: "NY", url: "https://pm.healthcaresource.com/CS/ellishospital", verified: "2026-12-05" },
  { name: "Crouse Hospital", state: "NY", url: "https://pm.healthcaresource.com/CS/crouse", verified: "2026-12-05" },
  { name: "UNC Health Southeastern", state: "NC", url: "https://pm.healthcaresource.com/CS/srmc", verified: "2026-12-05" },
  { name: "San Gorgonio Memorial Hospital", state: "CA", url: "https://pm.healthcaresource.com/CS/sgmh", verified: "2026-12-05" },
  { name: "Ridgecrest Regional Hospital", state: "CA", url: "https://pm.healthcaresource.com/CS/rrh", verified: "2026-12-05" },
  { name: "Auburn Community Hospital", state: "NY", url: "https://pm.healthcaresource.com/CS/auburnhospital", verified: "2026-12-05" },
  { name: "Holy Redeemer Health System", state: "PA", url: "https://careers.redeemerhealth.org/careers-home", verified: "2026-12-04" },
  { name: "Pacifica Hospital of the Valley", state: "CA", url: "https://pm.healthcaresource.com/CS/pacificahospital", verified: "2026-12-04" },
  { name: "St. John's Riverside Hospital", state: "NY", url: "https://careers-riversidehealth.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "AHMC Healthcare", state: "CA", url: "https://careers-ahmchealth.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "Prime Healthcare", state: "CA", url: "https://careers-primehealthcare.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "PIH Health", state: "CA", url: "https://jobs.pihhealth.org/us/en", verified: "2026-12-04" },
  { name: "Stanford Medicine Children's Health", state: "CA", url: "https://careers.stanfordchildrens.org/search-jobs", verified: "2026-12-04" },
  { name: "NorthBay Healthcare", state: "CA", url: "https://erou.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1", verified: "2026-12-04" },
  { name: "Emanate Health", state: "CA", url: "https://cvhp.wd5.myworkdayjobs.com/EmanateHealth", verified: "2026-12-04" },
  { name: "Madera Community Hospital", state: "CA", url: "https://maderach.bamboohr.com/careers", verified: "2026-12-04" },
  { name: "OakBend Medical Center", state: "TX", url: "https://careers-obmc.icims.com/jobs/search", verified: "2026-12-05" },
  { name: "Saratoga Hospital", state: "NY", url: "https://pm.healthcaresource.com/CS/saratogacare", verified: "2026-12-05" },
  { name: "Appalachian Regional Healthcare System", state: "NC", url: "https://pm.healthcaresource.com/CS/appalachian", verified: "2026-12-05" },
  { name: "Sonoma Valley Hospital", state: "CA", url: "https://careers-svh.icims.com/jobs/search", verified: "2026-12-05" },
  { name: "Cayuga Health", state: "NY", url: "https://cayugahealth.wd12.myworkdayjobs.com/CentralusH", verified: "2026-12-04" },
  { name: "Samaritan Medical Center", state: "NY", url: "https://samaritanhealth.wd12.myworkdayjobs.com/shsny", verified: "2026-12-04" },
  { name: "Blythedale Children's Hospital", state: "NY", url: "https://careers-blythedale.icims.com/jobs/search", verified: "2026-12-04" },
  { name: "White Plains Hospital", state: "NY", url: "https://montefiore.wd12.myworkdayjobs.com/WP", verified: "2026-12-04" },
  { name: "Novant Health", state: "NC", url: "https://jobs.novanthealth.org/careers-home/jobs", verified: "2026-12-05" },
  { name: "Grand Lake Health System", state: "OH", url: "https://grandlakehealth.wd10.myworkdayjobs.com/Grandlakehealth", verified: "2026-12-05" },
  { name: "Children's Health (Dallas)", state: "TX", url: "https://jobsearch.childrens.com", verified: "2026-12-05" },
  { name: "Stony Brook Medicine", state: "NY", url: "https://stonybrooku.taleo.net/careersection/11external/jobsearch.ftl", verified: "2026-12-05" },
  { name: "One Brooklyn Health", state: "NY", url: "https://careers.onebrooklynhealth.org/careers-home/jobs", verified: "2026-12-05" },
  { name: "Lee Health", state: "FL", url: "https://jobs.leehealth.org/", verified: "2026-12-04" },
  { name: "Lakeland Regional Health", state: "FL", url: "https://careers.mylrh.org/", verified: "2026-12-04" },
  { name: "Meadville Medical Center", state: "PA", url: "https://recruiting.ultipro.com/MEA1004MEVM/JobBoard/d561e1d3-aa5e-4c1b-bcf5-5319c6abdcac", verified: "2026-12-05" },
  { name: "Indiana Regional Medical Center", state: "PA", url: "https://recruiting.ultipro.com/IND1019INDI/JobBoard/2dbb7a3a-54b7-4c82-9c18-a0260627136b", verified: "2026-12-05" },
  { name: "Heritage Valley Health System", state: "PA", url: "https://recruiting.ultipro.com/HER1004HERIT/JobBoard/68189271-8c8d-4634-bb50-bd2edf375278", verified: "2026-12-05" },
  { name: "Independence Health System", state: "PA", url: "https://recruiting.ultipro.com/EXC1005EXCEH/JobBoard/a00363e2-39d4-4408-a790-fbd62f4846d8", verified: "2026-12-05" },
  { name: "Firelands Regional Medical Center", state: "OH", url: "https://recruiting.ultipro.com/FIR1028FRMC/JobBoard/aa965d38-1509-43d7-9a00-c84a96ce1cb9", verified: "2026-12-05" },
  { name: "Southern Ohio Medical Center", state: "OH", url: "https://mysomc.rec.pro.ukg.net/SOU1068SOMC/JobBoard/1735eb8a-40b2-43d2-89aa-99eea075dc4f", verified: "2026-12-05" },
  { name: "Augusta Health", state: "VA", url: "https://recruiting.ultipro.com/aug1000aug/JobBoard/02a29cd6-e7aa-4501-96be-6336647e3184", verified: "2026-12-05" },
  { name: "Erie County Medical Center", state: "NY", url: "https://ecmc462.rec.pro.ukg.net/ERI1003ECMC/JobBoard/4d1858fb-5b2a-499b-a320-4f1f4e5bcb06", verified: "2026-12-05" },
  { name: "Southeast Georgia Health System", state: "GA", url: "https://sghsukg.rec.pro.ukg.net/SOU1076SOUG/JobBoard/2de20fad-cb3f-4525-87cd-7bd1d3c2a720", verified: "2026-12-05" },
  { name: "Wyckoff Heights Medical Center", state: "NY", url: "https://recruiting.ultipro.com/WYC1000WHMC/JobBoard/5e6bf310-55e9-45dd-8252-85e4c670f433", verified: "2026-12-05" },
  { name: "Chesapeake Regional Healthcare", state: "VA", url: "https://crhukg.rec.pro.ukg.net/CHE1503CHPE/JobBoard/09584b08-b32f-4882-8c7b-223bbd8e3851", verified: "2026-12-05" },
  { name: "Colquitt Regional Medical Center", state: "GA", url: "https://recruiting.ultipro.com/COL1042CRME/JobBoard/5ac3f35f-7e01-49ff-ad53-0acc27b4cee7", verified: "2026-12-05" },
  { name: "Crisp Regional Hospital", state: "GA", url: "https://recruiting.ultipro.com/CRI1005CRISP/JobBoard/c74342f0-7984-4858-8545-16e720353c82", verified: "2026-12-05" },
  { name: "Barton Health", state: "CA", url: "https://recruiting2.ultipro.com/BAR1023BTHS/JobBoard/22edf9a1-6621-4bec-9730-f5384a308c49", verified: "2026-12-05" },
  { name: "OSS Health", state: "PA", url: "https://recruiting.ultipro.com/OSS1000OSSH/JobBoard/29d6cd00-310d-59ec-f3dc-321e71ce1992", verified: "2026-12-05" },
];

const idOf = (d) => `${d.name} (${d.state})`;

if (input.list === true) {
  const PAGE = 50;
  const words = (typeof input.search === "string" ? input.search : "").toLowerCase().split(/\s+/).filter(Boolean);
  const rows = DIRECTORY.filter((d) => words.every((w) => idOf(d).toLowerCase().includes(w))).sort((a, b) =>
    idOf(a).localeCompare(idOf(b)),
  );
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const page = Math.min(Math.max(1, Number.parseInt(String(input.page ?? "1"), 10) || 1), pages);
  return {
    directory: rows.slice((page - 1) * PAGE, page * PAGE).map((d) => ({ name: d.name, state: d.state, verified: d.verified })),
    total: rows.length,
    page,
    pages,
  };
}

const text = (v) => (typeof v === "string" ? v.trim() : "");
const employers = Array.isArray(input.employers) ? input.employers.map(text).filter(Boolean) : [];
if (employers.length === 0) {
  throw new Error('input.employers is required: names from the directory or careers sites, e.g. { "employers": ["Houston Methodist"] }. Send { "list": true } for the directory.');
}
if (employers.length > 50) throw new Error(`input.employers has ${employers.length} entries; send at most 50 per call.`);
const query = text(input.query);
const location = text(input.location);
const details = input.details === true;

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const byName = new Map(DIRECTORY.flatMap((d) => [[norm(idOf(d)), d], [norm(d.name), d]]));
const looksLikeSite = (s) => /^https?:\/\//i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(s);

// "Johns Creek, GA, 30097", "US-GA-Martinez", "Clayton, Georgia", "Texas-Dallas-4855 Harry
// Hines Blvd", "Vernon, Texas": the city and two-letter state where the text names them,
// null where it does not (a campus name like "TMC/Children's Hospital").
const STATES = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
  connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID",
  illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA",
  maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
  mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
  tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA",
  "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};
const CODES = new Set(Object.values(STATES));
const stateOf = (s) => {
  const t = s.trim();
  if (CODES.has(t.toUpperCase()) && t.length === 2) return t.toUpperCase();
  return STATES[t.toLowerCase()] ?? null;
};
const cityState = (loc) => {
  if (!loc) return { city: null, state: null };
  const us = loc.match(/^US-([A-Z]{2})-(.+)$/);
  if (us) return { city: us[2].trim(), state: us[1] };
  const dashed = loc.match(/^([A-Za-z ]+)-([A-Za-z .'-]+?)-/);
  if (dashed && stateOf(dashed[1])) return { city: dashed[2].trim(), state: stateOf(dashed[1]) };
  const parts = loc.split(",").map((p) => p.trim()).filter(Boolean);
  for (let i = 1; i < parts.length; i++) {
    const st = stateOf(parts[i].replace(/\s+\d{5}(-\d{4})?$/, ""));
    if (st) return { city: parts[i - 1], state: st };
  }
  // A bare town ("Denton"), as some boards write it: a city, with the state left to the
  // employer's own. A campus or building name carries a dash, a slash or a digit.
  if (/^[A-Za-z][A-Za-z .']{1,30}$/.test(loc.trim()) && loc.trim().split(/\s+/).length <= 3) {
    return { city: loc.trim(), state: null };
  }
  return { city: null, state: null };
};

// Employers are read side by side, a few at a time, so one slow site does not hold the rest.
const AT_ONCE = 6;
const secondsSince = (t) => Math.round((Date.now() - t) / 100) / 10;

const readBoard = async (label, entry) => {
  const args = { maxJobs: 2000 };
  if (entry) args.url = entry.url;
  else if (looksLikeSite(label)) args.url = label;
  else args.company = label;
  if (query) args.query = query;
  if (location) args.location = location;
  if (details) args.details = 100;
  const board = await bowmark.job_search.atCompany(args, { timeoutMs: 55000 });
  const fetchedAt = new Date().toISOString();
  const warnings = [...board.warnings];
  if (args.company && board.detectedBy === "name") {
    warnings.unshift(`"${label}" is not in the directory and was matched by name to ${board.boardUrl}; check it is the right employer.`);
  }
  return {
    ats: board.ats,
    boardUrl: board.boardUrl,
    total: board.total,
    warnings,
    jobs: board.jobs.map((j) => {
      const place = cityState(j.location);
      return {
        employer: entry ? entry.name : (board.company ?? label),
        ats: j.source,
        id: j.id,
        title: j.title,
        location: j.location,
        city: place.city,
        state: place.state ?? (entry ? entry.state : null),
        department: j.department,
        shift: j.shift,
        employmentType: j.employmentType,
        postedAt: j.postedAt,
        payMin: j.salaryMin,
        payMax: j.salaryMax,
        payPeriod: j.salaryPeriod,
        payCurrency: j.salaryCurrency,
        applyUrl: j.url,
        requiresAccountToApply: j.requiresAccountToApply,
        fetchedAt,
      };
    }),
  };
};

const readApploi = async (entry) => {
  const args = { state: entry.apploi.state, employer: entry.apploi.employer, maxJobs: 1000 };
  if (query) args.query = query;
  const res = await bowmark.providers.apploi.searchJobs(args);
  const fetchedAt = new Date().toISOString();
  const want = location.toLowerCase();
  const rows = want ? res.jobs.filter((j) => (j.location ?? "").toLowerCase().includes(want)) : res.jobs;
  return {
    ats: "apploi",
    boardUrl: null,
    total: res.total,
    warnings: res.warnings,
    jobs: rows.map((j) => {
      const place = cityState(j.location);
      const unit = j.pay ? j.pay.unit : null;
      return {
        employer: j.employer ?? entry.name,
        ats: "apploi",
        id: j.id,
        title: j.title,
        location: j.address ?? j.location,
        city: place.city,
        state: place.state ?? entry.state,
        department: null,
        shift: [],
        employmentType: j.jobType,
        postedAt: j.postedDate,
        payMin: j.pay ? j.pay.min : null,
        payMax: j.pay ? j.pay.max : null,
        payPeriod: unit === "PER_HOUR" ? "HOURLY" : unit === "PER_YEAR" ? "YEARLY" : unit,
        payCurrency: j.pay ? "USD" : null,
        applyUrl: j.url,
        requiresAccountToApply: false,
        fetchedAt,
      };
    }),
  };
};

const readOne = async (label) => {
  const started = Date.now();
  const entry = byName.get(norm(label)) ?? null;
  try {
    const r = entry && entry.apploi ? await readApploi(entry) : await readBoard(label, entry);
    return {
      status: {
        employer: entry ? idOf(entry) : label,
        ok: true,
        ats: r.ats,
        boardUrl: r.boardUrl,
        total: r.total,
        returned: r.jobs.length,
        seconds: secondsSince(started),
        error: null,
        warnings: r.warnings,
      },
      jobs: r.jobs,
    };
  } catch (err) {
    return {
      status: {
        employer: entry ? idOf(entry) : label,
        ok: false,
        ats: null,
        boardUrl: null,
        total: null,
        returned: 0,
        seconds: secondsSince(started),
        error: String(err && err.message ? err.message : err),
        warnings: [],
      },
      jobs: [],
    };
  }
};

const results = [];
for (let i = 0; i < employers.length; i += AT_ONCE) {
  results.push(...(await Promise.all(employers.slice(i, i + AT_ONCE).map(readOne))));
}

// A line about which network address a request left from says nothing about the jobs.
const aboutAnAddress = (w) => /\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/.test(w);
const warnings = [];
for (const r of results) {
  r.status.warnings = r.status.warnings.filter((w) => !aboutAnAddress(w));
  if (!r.status.ok) warnings.push(`${r.status.employer}: not read. ${r.status.error}`);
  for (const w of r.status.warnings) warnings.push(`${r.status.employer}: ${w}`);
}
// Every employer failing is still an answer: the per-employer rows say which name was not
// found and why, and a caller checking a list of names needs exactly that. Throwing here
// made the run `error` with `result: null`, so the caller lost every row.
if (results.length > 0 && results.every((r) => !r.status.ok)) {
  warnings.unshift(`No employer could be read, so there are no jobs. Each row in \`employers\` says why.`);
}

return {
  jobs: results.flatMap((r) => r.jobs),
  employers: results.map((r) => r.status),
  warnings,
};
