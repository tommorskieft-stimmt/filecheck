# Synthetische test voor toegevoegde routes: een rechte weg met drie meetvakken,
# waarvan één de verkeerde kant op. Schrijft test/route.xml.gz. Gebruik test/make-routes.mjs voor de bijbehorende routes.
import gzip, json, os
here = os.path.dirname(os.path.abspath(__file__))
lat, lon0 = 52.3, 6.80
def pts(a, b, n=6):  # punten tussen lengtegraad a en b
    return ' '.join(f'{lat:.6f} {a + (b - a) * i / (n - 1):.6f}' for i in range(n))
def site(id, name, a, b, length):
    return (f'<roa:measurementSite id="{id}" version="1"><roa:measurementSiteName><com:values><com:value lang="nl">{name}</com:value></com:values></roa:measurementSiteName>'
            f'<roa:measurementSiteLocation><loc:locationContainedInItinerary index="0"><loc:location><loc:supplementaryPositionalDescription><loc:lengthAffected>{length}</loc:lengthAffected></loc:supplementaryPositionalDescription>'
            f'<loc:gmlLineString><loc:posList>{pts(a, b)}</loc:posList></loc:gmlLineString></loc:location></loc:locationContainedInItinerary></roa:measurementSiteLocation></roa:measurementSite>')
def meas(id, cur, norm):
    return (f'<roa:siteMeasurements><roa:measurementSiteReference targetClass="roa:MeasurementSite" id="{id}" version="1"/><roa:basicData><roa:travelTime><roa:duration>{cur}</roa:duration></roa:travelTime>'
            f'<roa:normallyExpectedTravelTime><roa:duration>{norm}</roa:duration></roa:normallyExpectedTravelTime></roa:basicData><roa:measurementTimeDefault><roa:timeValue>2026-12-17T06:20:00Z</roa:timeValue></roa:measurementTimeDefault></roa:siteMeasurements>')
# 0.01 graad lengte op 52.3 is ongeveer 680 meter
xml = ('<?xml version="1.0"?><mc:messageContainer><mc:payload><com:publicationTime>2026-12-17T06:20:00Z</com:publicationTime><roa:measurementSiteTable>'
       + site('TEST_A', 'Teststraat_Begin_Midden', 6.81, 6.82, 680)
       + site('TEST_B', 'Teststraat_Midden_Eind', 6.82, 6.835, 1020)
       + site('TEST_TERUG', 'Teststraat_Eind_Begin', 6.835, 6.81, 1700)
       + site('TEST_ANDERS', 'Andereweg_X_Y', 6.70, 6.71, 680)
       + '</roa:measurementSiteTable></mc:payload><mc:payload>'
       + meas('TEST_A', 60, 40) + meas('TEST_B', 70, 60) + meas('TEST_TERUG', 100, 100) + meas('TEST_ANDERS', 30, 30)
       + '</mc:payload></mc:messageContainer>')
with gzip.open(os.path.join(here, 'route.xml.gz'), 'wt') as f: f.write(xml)
print('ok')
