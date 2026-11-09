# Sortides de grups

Regles que ha de complir la jornada quan hi ha grups de sortida (`grupsFora`). Les proves són a `tests/visual/guardies.spec.js` (les que parlen de «sortida»).

## Vocabulari

- **Grup que surt sencer**: és fora durant l'horari de la sortida; les seves classes d'aquelles hores no es fan.
- **Horari de la sortida** (`grupHores`, desat com a `groupHours`): `{ from, to }` per grup, p. ex. de 9:50 a 14:00. Hi entra cada sessió que hi comença; el pati compta com a les 10:45 (`hourInOutingWindow`). Sense horari, el grup és fora tot el dia.
- **Sortida parcial** (`partialGroups`): en surt una part; la classe es fa amb qui es queda.
- **Acompanyant** (`grupProfessorsFora`): professor que va amb un grup. Falta durant l'horari de la sortida.
- **Alliberat** (`grupProfessorsAlliberats`): qui tenia classe només amb grups que són fora sencers a aquella hora. Queda lliure i pot cobrir guàrdies.
- **Absència d'acompanyant treta a mà** (`outingDismissed`): ja no es torna a afegir automàticament.

## Regles

1. Una classe amb **tots** els grups fora sencers a aquella hora no es cobreix, falti qui falti (`classWithGroupsOut`):
   - les absències dels acompanyants no la inclouen;
   - si algú hi falta, la fila diu «Grup de sortida», sense selector, i no compta com a pendent;
   - l'assignació automàtica no hi posa ningú;
   - la vista del professorat i les pantalles no la mostren;
   - si algú la cobria, la cobertura es treu.
   Fora de l'horari de la sortida, el grup hi és i la classe es fa amb normalitat.
2. Les classes de l'acompanyant dins l'horari de la sortida amb grups que es queden, o que només surten en part, sí que es cobreixen (`syncOutingAbsences`). Fora de l'horari, l'acompanyant hi és.
3. Mentre dura la sortida, l'acompanyant no pot cobrir cap guàrdia, tampoc a les hores lliures («No disponible · de sortida»). Fora de l'horari, sí. Si ja en cobria alguna, la deixa.
4. Només queda alliberat qui no és acompanyant i té classe exclusivament amb grups que són fora sencers a aquella hora. Una sortida parcial no allibera ningú. Les hores fora de la sortida surten com a «Fora de l'horari de la sortida».
5. Si es treu a mà una absència d'acompanyant (×, la casella de l'horari o «Neteja»), no torna en cap recàlcul. Tornar-la a marcar la fa manual.
6. En copiar una sortida a altres dies:
   - es copien els grups, els acompanyants, les sortides parcials i l'horari de cada grup;
   - els alliberats es calculen amb l'horari de cada dia;
   - el mateix dia de la setmana conserva el que s'ha triat a mà.
7. En treure grups o acompanyants, les absències derivades marxen amb la seva cobertura i observació.
8. Obrir una jornada recalcula tot això sense desar res. Una jornada publicada actualitza la seva vista pública, on la línia «Sortides complementàries» mostra l'horari de cada grup.
9. `groupHours` i `outingDismissed` només es desen si tenen contingut (les regles de Firestore els accepten com a opcionals).
