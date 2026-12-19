import {shortcut} from './routines.mjs'
import {appKey} from './app-pages.mjs'

// Candidate actions only. The controller checks every proposal against the
// current page, permissions and repetition budget, including model proposals.
export function propose({task:t,view,prior,experience,creatorAction,canSee,meal,required,added}){
  const deliveryTab=meal && view.find(n=>n.label==='外卖' && n.ops.includes('tap'))
  const results=deliveryTab && view.some(n=>n.label==='团购') && view.some(n=>/综合排序|问小团|全部/.test(n.label))
  const choseDelivery=t.history.some(h=>h.op==='tap' && h.label==='外卖')
  if(meal && canSee && results && choseDelivery)return {op:'inspect'}
  const submit=view.filter(n=>n.label==='搜索' && n.ops.includes('tap'))
  const justTyped=t.history.at(-1)?.op==='type' && view.some(n=>n.ops.includes('search'))
  const options=op=>view.filter(n=>n.ops.includes(op))
  const spec=options('dismissSpec')
  const free=options('freeOption')
  const review=options('checkout')
  const boxes=options('type').filter(n=>n.label==='搜索框')
  const entries=options('tap').filter(n=>n.label==='搜索入口')
  const delivery=view.filter(n=>n.label==='外卖' && (n.ops.includes('tap') || (t.readOnly && n.ops.includes('gesture'))))
  const preferred=!prior && t.routine && !justTyped && shortcut(t.routine.kind,view,t.history)
  if(creatorAction)return creatorAction
  if(t.readOnly && t.app==='美团' && !prior && !t.history.length && !delivery.length &&
      !entries.length && !boxes.length && !view.some(n=>/综合排序|距离最近|月售|配送费/.test(n.label))){
    const back=options('tap').filter(n=>/^(返回|返回上一页|返回 按钮)$/.test(n.label))
    if(back.length===1)return {op:'tap',id:back[0].id}
  }
  else if(t.mealSearch && !t.history.length && delivery.length===1 && !view.some(n=>n.label==='综合排序'))
    return {op:delivery[0].ops.includes('tap')?'tap':'gesture',id:delivery[0].id}
  else if(t.query && !prior && !t.history.some(x=>x.op==='type') && boxes.length===1)
    return {op:'type',id:boxes[0].id,text:t.query}
  else if(t.query && !prior && (!t.history.length || (t.mealSearch && t.history.at(-1)?.label==='外卖')) && entries.length===1 && boxes.length===0)
    return {op:'tap',id:entries[0].id}
  else if(t.query && justTyped && !submit.length && options('search').length===1)
    return {op:'search',id:options('search')[0].id}
  else if(!prior && !t.history.length && appKey(t.app)==='美团' && (t.semantic?t.nearby || t.permission.cart || t.permission.checkout:/外卖/.test(t.goal)) &&
    delivery.length===1 && !view.some(n=>n.label==='综合排序' || n.label==='去结算'))
    return {op:delivery[0].ops.includes('tap')?'tap':'gesture',id:delivery[0].id}
  else if(preferred)return preferred
  else if(!t.creator && !prior && experience?.fast && !justTyped)return {op:'tap',id:experience.fast.id,replayed:true}
  else if(results && !choseDelivery)return {op:'tap',id:deliveryTab.id}
  else if(justTyped && submit.length===1)return {op:'tap',id:submit[0].id}
  else if(added && spec.length===1 && (t.permission.freeOption || t.permission.checkout))
    return {op:'dismissSpec',id:spec[0].id}
  else if(free.length===1 && required)return {op:'freeOption',id:free[0].id}
  else if(required && t.permission.freeOption && !view.some(n=>n.label.includes('请选择必选品')))
    return {op:'tap',id:required.id}
  else if(review.length && !t.permission.cart && !spec.length && !required)
    return {op:'checkout',id:review[0].id}
  else if(meal && canSee && view.some(n=>n.label==='综合排序') &&
      !view.some(n=>n.label.length>=2 && t.goal.includes(n.label) && !/搜索|外卖/.test(n.label) && n.ops.includes('tap')))return {op:'inspect'}
}
