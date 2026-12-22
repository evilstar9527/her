import {clip,containsSecret,localDate,MASK} from '../infrastructure/util.mjs'
import {excludedTurns} from './facts.mjs'
import {privateOnly} from '../mind/privacy.mjs'

// A view over live sources. Never keep a second copy after a correction or mute.
const safe=x=>typeof x==='string'&&x.trim()&&!x.includes(MASK)&&!containsSecret(x)&&privateOnly(x)
export function companion(db,now){
  const excluded=excludedTurns(db)
  const events=db.journal.entries.filter(x=>x.at<=now&&x.at>(db.fence||0)&&!excluded.has(x.id)&&
    !x.uncertainName&&safe(x.user)&&!x.user.includes('转写存疑')&&safe(x.thought))
  const byId=new Map(events.map(x=>[x.id,x]))
  const recent=events.findLast(x=>x.related&&byId.get(x.related)?.at<x.at)
  const earlier=recent&&byId.get(recent.related)
  const finds=db.curiosity.paused?[]:db.curiosity.finds.filter(x=>x.at>(db.fence||0))
  const reading=finds.findLast(x=>x.at<=now&&x.feedback!=='mute'&&safe(x.fact)&&safe(x.source)&&safe(x.topic))
  const parent=reading?.parent&&finds.find(x=>x.id===reading.parent&&x.topic===reading.topic&&
    x.at<reading.at&&x.feedback!=='mute'&&safe(x.thought))
  return {
    ...(earlier?{together:{from:localDate(earlier.at),then:clip(earlier.thought,100),
      date:localDate(recent.at),now:clip(recent.thought,100)}}:{}),
    ...(reading?{reading:{date:localDate(reading.at),source:clip(reading.source,42),topic:clip(reading.topic,32),
      fact:clip(reading.fact,128),opinion:safe(reading.thought)?clip(reading.thought,90):undefined,
      ...(parent&&safe(reading.change)?{before:clip(parent.thought,72),change:clip(reading.change,96)}:{})}}:{})
  }
}
