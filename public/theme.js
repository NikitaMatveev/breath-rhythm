// Фон лендинга и /practice/. Обычный скрипт в <head>, а не модуль: нужен до первой отрисовки, чтобы ночью не мигнул светлый фон.
// Часы — местные, посетителя.
// Светлый фон с DAY_FROM до DAY_TO, январь — декабрь, Северное полушарие (19.5 = 19:30); в Южном — сдвиг на полгода.
// В тропиках день почти не меняется — часы одни на весь год.
var DAY_FROM = [7, 7, 7, 6, 6, 6, 6, 6, 7, 7, 7, 7];
var DAY_TO = [17, 17.5, 18.5, 19.5, 20, 20.5, 20.5, 20, 19, 18, 17, 17];
var TROPIC_FROM = 6.5, TROPIC_TO = 18.5;
// Часовые пояса по широте главного города в базе IANA (zone.tab), вместе с прежними названиями поясов
var zones = function (list) { return new RegExp('^(' + list.join('|') + ')$'); };
var SOUTH = zones([
  'Africa/(Gaborone|Johannesburg|Maputo|Maseru|Mbabane)',
  'America/(Argentina/.+|Asuncion|Buenos_Aires|Catamarca|Cordoba|Coyhaique|Jujuy|Mendoza|Montevideo|Punta_Arenas|Rosario|Santiago)',
  'Antarctica/.+|Atlantic/(South_Georgia|Stanley)|Australia/(?!Darwin|Lindeman|North).+|Chile/.+|Indian/Kerguelen|NZ.*',
  'Pacific/(Auckland|Chatham|Easter|Norfolk|Pitcairn)'
]);
var TROPICS = zones([
  'Africa/(Abidjan|Accra|Addis_Ababa|Asmara|Asmera|Bamako|Bangui|Banjul|Bissau|Blantyre|Brazzaville|Bujumbura|Conakry|Dakar|Dar_es_Salaam|Djibouti|Douala|Freetown|Harare|Juba|Kampala|Khartoum|Kigali|Kinshasa|Lagos|Libreville|Lome|Luanda|Lubumbashi|Lusaka|Malabo|Mogadishu|Monrovia|Nairobi|Ndjamena|Niamey|Nouakchott|Ouagadougou|Porto-Novo|Sao_Tome|Timbuktu|Windhoek)',
  'America/(Anguilla|Antigua|Araguaina|Aruba|Bahia|Bahia_Banderas|Barbados|Belem|Belize|Boa_Vista|Bogota|Campo_Grande|Cancun|Caracas|Cayenne|Cayman|Costa_Rica|Cuiaba|Curacao|Dominica|Eirunepe|El_Salvador|Fortaleza|Grand_Turk|Grenada|Guadeloupe|Guatemala|Guayaquil|Guyana|Havana|Jamaica|Kralendijk|La_Paz|Lima|Lower_Princes|Maceio|Managua|Manaus|Marigot|Martinique|Mazatlan|Merida|Mexico_City|Montserrat|Noronha|Panama|Paramaribo|Port-au-Prince|Port_of_Spain|Porto_Acre|Porto_Velho|Puerto_Rico|Recife|Rio_Branco|Santarem|Santo_Domingo|Sao_Paulo|St_Barthelemy|St_Kitts|St_Lucia|St_Thomas|St_Vincent|Tegucigalpa|Tortola|Virgin)',
  'Asia/(Aden|Bangkok|Brunei|Calcutta|Colombo|Dili|Ho_Chi_Minh|Hong_Kong|Jakarta|Jayapura|Kolkata|Kuala_Lumpur|Kuching|Macao|Macau|Makassar|Manila|Phnom_Penh|Pontianak|Rangoon|Saigon|Singapore|Ujung_Pandang|Vientiane|Yangon)',
  'Atlantic/(Cape_Verde|St_Helena)|Australia/(Darwin|Lindeman|North)|Brazil/.+|Indian/(?!Kerguelen).+|Mexico/(BajaSur|General)',
  'Pacific/(?!Auckland|Chatham|Easter|Midway|Norfolk|Pitcairn).+|US/(Hawaii|Samoa)|Cuba|HST|Hongkong|Jamaica|Kwajalein|Singapore'
]);
function setTheme(choice) {
  var now = new Date(), h = now.getHours() + now.getMinutes() / 60;
  var zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  var m = (now.getMonth() + (SOUTH.test(zone) ? 6 : 0)) % 12;
  var tropics = TROPICS.test(zone);
  var from = tropics ? TROPIC_FROM : DAY_FROM[m], to = tropics ? TROPIC_TO : DAY_TO[m];
  var theme = choice || (h >= from && h < to ? 'light' : 'dark');
  document.documentElement.dataset.bg = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'light' ? '#f5f3ee' : '#1c2024';
}
setTheme();
