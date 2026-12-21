export const coefficientSetting='routing.codex_plan_coefficients';
export const defaultCoefficients=Object.freeze({20:0.1,100:1,200:2,500:5});

export function validPlanCoefficient(price,coefficient){
  return Number.isFinite(price)&&price>0&&Number(price.toFixed(2))===price&&Number.isSafeInteger(Math.round(price*100))&&
    Number.isFinite(coefficient)&&coefficient>0&&coefficient<=1000000;
}

export function validPlanCoefficientOverrides(value){
  return value!==null&&typeof value==='object'&&!Array.isArray(value)&&
    Object.entries(value).every(([price,coefficient])=>String(Number(price))===price&&validPlanCoefficient(Number(price),coefficient));
}

export function planCoefficient(account){
  const price=account.subscription_monthly_usd;
  if(!Number.isFinite(price)||price<=0)return null;
  return account.codex_coefficient_overrides?.[price]??defaultCoefficients[price]??null;
}
