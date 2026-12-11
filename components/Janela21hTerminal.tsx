'use client';

import React, { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } from 'react';
import {
  Clock,
  CheckCircle,
  RefreshCw,
  TrendingDown,
  X
} from 'lucide-react';
import {
  getMaputoTimeDetails,
  getMaputoTodayDate,
  calculate21hIncrement,
  MaputoTimeDetails
} from '@/lib/maputoTime';
import { useAuth } from '@/context/AuthContext';
import { db } from '@/src/firebase';
import {
  doc,
  setDoc,
  addDoc,
  collection,
  serverTimestamp
} from 'firebase/firestore';
import TapRiseModal from '@/components/TapRiseModal';
import { COMMODITY_SPECS, getLiveQuote, getDeterministicCandles } from '@/lib/globalMarketEngine';

interface CandleData {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

type Timeframe = 'M1' | 'M5' | 'M15' | 'H1';

function createSeedCandles(tf: Timeframe, basePrice = 1482.50): CandleData[] {
  const counts: Record<Timeframe, { count: number; intervalMins: number; vol: number }> = {
    M1: { count: 32, intervalMins: 1, vol: 0.8 },
    M5: { count: 26, intervalMins: 5, vol: 2.0 },
    M15: { count: 22, intervalMins: 15, vol: 4.2 },
    H1: { count: 18, intervalMins: 60, vol: 8.5 }
  };

  const cfg = counts[tf];
  const list: CandleData[] = [];
  let currentClose = basePrice;
  const now = new Date();

  for (let i = 0; i < cfg.count; i++) {
    const wave = Math.sin((i + 1) * 0.45) * 0.5 + Math.cos((i + 1) * 0.3) * 0.5;
    const delta = wave * cfg.vol;
    const open = Number((currentClose - delta).toFixed(2));
    const close = Number(currentClose.toFixed(2));
    const high = Number((Math.max(open, close) + cfg.vol * 0.35).toFixed(2));
    const low = Number((Math.min(open, close) - cfg.vol * 0.35).toFixed(2));

    const candleTime = new Date(now.getTime() - i * cfg.intervalMins * 60 * 1000);
    const h = String(candleTime.getHours()).padStart(2, '0');
    const m = String(candleTime.getMinutes()).padStart(2, '0');

    list.unshift({ time: `${h}:${m}`, open, high, low, close });
    currentClose = open;
  }

  return list;
}

interface Janela21hTerminalProps {
  dailyConfig: {
    actionType: 'buy' | 'sell';
    date: string;
    startHour: number;
    endHour: number;
    forceOpen: boolean;
  };
  onOrderExecuted?: (newBalance: number) => void;
}

const INITIAL_TERMINAL_CANDLES: Record<Timeframe, CandleData[]> = {
  M1: createSeedCandles('M1'),
  M5: createSeedCandles('M5'),
  M15: createSeedCandles('M15'),
  H1: createSeedCandles('H1')
};

const emptySubscribe = () => () => {};

export default function Janela21hTerminal({ dailyConfig, onOrderExecuted }: Janela21hTerminalProps) {
  const { user, userProfile, updateBalance } = useAuth();

  const isMounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );

  const [maputoTime, setMaputoTime] = useState<MaputoTimeDetails>(() => getMaputoTimeDetails());
  const [chartType, setChartType] = useState<'candle' | 'line'>('candle');
  const [timeframe, setTimeframe] = useState<Timeframe>('M5');

  // Cotação Ao Vivo
  const [currentPrice, setCurrentPrice] = useState<number>(1482.50);
  const [lastTickDir, setLastTickDir] = useState<'up' | 'down'>('up');

  // Armazenamento estável por timeframe
  const storeRef = useRef<Record<Timeframe, CandleData[]>>({
    M1: [...INITIAL_TERMINAL_CANDLES.M1],
    M5: [...INITIAL_TERMINAL_CANDLES.M5],
    M15: [...INITIAL_TERMINAL_CANDLES.M15],
    H1: [...INITIAL_TERMINAL_CANDLES.H1]
  });

  const [candles, setCandles] = useState<CandleData[]>(() => INITIAL_TERMINAL_CANDLES.M5);

  // Estados de Execução da Ordem
  const [isProcessingOrder, setIsProcessingOrder] = useState<boolean>(false);
  const [processingCountdown, setProcessingCountdown] = useState<number>(8);
  const [processingSide, setProcessingSide] = useState<'buy' | 'sell'>('buy');
  const [orderModalResult, setOrderModalResult] = useState<{
    open: boolean;
    won: boolean;
    gain: number;
    loss: number;
    newBalance: number;
    action: 'buy' | 'sell';
    ticket: string;
  }>({
    open: false,
    won: false,
    gain: 0,
    loss: 0,
    newBalance: 0,
    action: 'buy',
    ticket: ''
  });

  // Modal para avisos de saldo insuficiente ou login
  const [modalNotice, setModalNotice] = useState<{
    isOpen: boolean;
    title: string;
    description: string;
    variant: 'primary' | 'warning' | 'danger' | 'info';
  } | null>(null);

  // Controle offline/online
  const isOfflineRef = useRef<boolean>(false);
  const offlineTimeRef = useRef<number | null>(null);

  useEffect(() => {
    const handleOffline = () => {
      isOfflineRef.current = true;
      offlineTimeRef.current = Date.now();
    };

    const handleOnline = () => {
      isOfflineRef.current = false;
      if (offlineTimeRef.current) {
        const elapsedSec = Math.max(1, Math.round((Date.now() - offlineTimeRef.current) / 1000));
        offlineTimeRef.current = null;

        const steps = Math.min(30, Math.max(3, Math.floor(elapsedSec / 2)));
        let deltaSum = 0;
        for (let i = 0; i < steps; i++) {
          deltaSum += (Math.random() - 0.49) * 0.5;
        }

        setCurrentPrice((prev) => {
          const nextPrice = Number((prev + deltaSum).toFixed(2));
          setLastTickDir(nextPrice >= prev ? 'up' : 'down');

          const currentList = storeRef.current[timeframe];
          const now = new Date();
          const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
          currentList.push({
            time: timeStr,
            open: prev,
            high: Math.max(prev, nextPrice) + 0.35,
            low: Math.min(prev, nextPrice) - 0.35,
            close: nextPrice
          });
          if (currentList.length > 35) currentList.shift();
          setCandles([...currentList]);

          return nextPrice;
        });
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [timeframe]);

  useEffect(() => {
    const timer = setInterval(() => {
      setMaputoTime(getMaputoTimeDetails());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const handleTimeframeChange = (newTf: Timeframe) => {
    setTimeframe(newTf);
    setCandles([...storeRef.current[newTf]]);
  };

  const bmmSpec = useMemo(() => COMMODITY_SPECS.find((s) => s.id === 'bmm') || COMMODITY_SPECS[0], []);

  // Motor sincronizado com a Hora Oficial de Moçambique e o Motor Global
  useEffect(() => {
    if (!isMounted) return;

    const syncMarket = () => {
      if (isOfflineRef.current) return;

      const quote = getLiveQuote(bmmSpec);
      setCurrentPrice(quote.price);
      setLastTickDir(quote.lastTickDir);

      const updatedCandles = getDeterministicCandles(bmmSpec, timeframe, 35);
      setCandles(
        updatedCandles.map((c) => ({
          time: c.time,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close
        }))
      );
    };

    syncMarket();
    const interval = setInterval(syncMarket, 1000);
    return () => clearInterval(interval);
  }, [bmmSpec, timeframe, isMounted]);

  const rawBalance = (userProfile as any)?.balance ?? (userProfile as any)?.saldoVirtual ?? 0;
  const userBalance = Number(rawBalance);
  const todayMaputoStr = maputoTime.dateStr;
  const userClaimedToday = (userProfile as any)?.lastClaimDate === todayMaputoStr;
  const isWindowActive = maputoTime.isInWindow || dailyConfig.forceOpen;

  // Execução de Ordem na Bolsa (Janela 21h)
  const handleExecuteOrder = async (action: 'buy' | 'sell') => {
    if (!user) {
      setModalNotice({
        isOpen: true,
        title: 'Autenticação Necessária',
        description: 'Por favor, inicie sessão para confirmar a ordem.',
        variant: 'warning'
      });
      return;
    }

    if (isProcessingOrder) return;

    // 1. Margem mínima necessária para abrir ordem (100 MT)
    if (userBalance < 100) {
      setModalNotice({
        isOpen: true,
        title: 'Margem Insuficiente',
        description: 'É necessária uma margem mínima de 100,00 MT para abrir uma ordem de mercado.',
        variant: 'warning'
      });
      return;
    }

    // 2. Fim de semana (Sábado e Domingo mercado fechado)
    if (maputoTime.isWeekend && !dailyConfig.forceOpen) {
      setModalNotice({
        isOpen: true,
        title: 'Mercado Fechado',
        description: 'A Mesa de Operações da Bolsa de Mercadorias funciona de segunda a sexta. As negociações reabrem segunda-feira às 21:00.',
        variant: 'info'
      });
      return;
    }

    // 3. Meio da semana (Segunda a Sexta): SEMPRE OPERA com contagem de 8 segundos!
    // Avaliação matemática e de regras:
    // - Antes das 21:00 ou após as 21:30 -> Perde 100 MT
    // - Já ganhou hoje (userClaimedToday) -> Perde 100 MT
    // - Dentro das 21:00 às 21:30:
    //     se ação === adminAction -> Ganha incremento oficial (+4.73% do saldo)
    //     se ação !== adminAction -> Perde 100 MT
    const isWithinWindow = maputoTime.isInWindow || dailyConfig.forceOpen;
    let won = false;
    let gain = 0;
    let loss = 0;

    if (!isWithinWindow) {
      won = false;
      loss = 100;
    } else if (userClaimedToday) {
      won = false;
      loss = 100;
    } else if (action === dailyConfig.actionType) {
      won = true;
      try {
        const res = calculate21hIncrement(userBalance);
        gain = res.increment;
      } catch {
        gain = Math.round(userBalance * 0.0473 * 100) / 100;
      }
    } else {
      won = false;
      loss = 100;
    }

    const finalBalance = won
      ? Number((userBalance + gain).toFixed(2))
      : Math.max(0, Number((userBalance - loss).toFixed(2)));

    const orderTicket = `TR-${Math.floor(100000 + Math.random() * 900000)}`;

    try {
      setIsProcessingOrder(true);
      setProcessingSide(action);
      setProcessingCountdown(8);

      // Contagem regressiva obrigatória de 8 segundos estilo MT5
      for (let sec = 8; sec > 0; sec--) {
        setProcessingCountdown(sec);
        await new Promise((r) => setTimeout(r, 1000));
      }
      setProcessingCountdown(0);

      const userRef = doc(db, 'users', user.uid);
      const updatePayload: Record<string, any> = {
        balance: finalBalance,
        saldoVirtual: finalBalance,
        patrimonioTotal: finalBalance,
        atualizadoEm: serverTimestamp()
      };

      if (won) {
        updatePayload.lastClaimDate = todayMaputoStr;
      }

      await setDoc(userRef, updatePayload, { merge: true });

      await addDoc(collection(db, 'transactions'), {
        uid: user.uid,
        userId: user.uid,
        userEmail: user.email || '',
        userName: (userProfile as any)?.nome || 'Investidor TapRise',
        ticket: orderTicket,
        type: won ? 'ordem_21h_lucro' : 'ordem_21h_perda',
        amount: won ? gain : -loss,
        oldBalance: userBalance,
        newBalance: finalBalance,
        actionType: action,
        date: todayMaputoStr,
        timestamp: serverTimestamp(),
        description: won
          ? `Execução de ${action === 'buy' ? 'COMPRA' : 'VENDA'} (+${gain.toFixed(2)} MT)`
          : `Execução de ${action === 'buy' ? 'COMPRA' : 'VENDA'} (-${loss.toFixed(2)} MT)`
      });

      if (updateBalance) {
        updateBalance(finalBalance, finalBalance);
      }
      if (onOrderExecuted) {
        onOrderExecuted(finalBalance);
      }

      // Exibe diretamente o card Ordem Encerrada com o resultado exato
      setOrderModalResult({
        open: true,
        won,
        gain,
        loss,
        newBalance: finalBalance,
        action,
        ticket: orderTicket
      });
    } catch (err: any) {
      console.error('Erro na ordem:', err);
      const isPermissionError =
        err?.code === 'permission-denied' ||
        String(err?.message || '').toLowerCase().includes('missing or insufficient permissions');
      setModalNotice({
        isOpen: true,
        title: isPermissionError ? 'Permissão Negada no Firebase' : 'Falha na Ordem',
        description: isPermissionError
          ? 'As regras do Firestore no projeto mz-trader estão a bloquear esta operação. Publique as regras do ficheiro firestore.rules na Consola do Firebase.'
          : `Falha ao processar a ordem: ${err.message || 'Erro de conexão'}`,
        variant: 'danger'
      });
    } finally {
      setIsProcessingOrder(false);
      setProcessingCountdown(8);
    }
  };

  const chartHeight = 210;
  const chartWidth = 720;

  const minPrice = useMemo(() => {
    const lows = candles.map((c) => c.low);
    return Math.min(...lows, currentPrice) - 0.6;
  }, [candles, currentPrice]);

  const maxPrice = useMemo(() => {
    const highs = candles.map((c) => c.high);
    return Math.max(...highs, currentPrice) + 0.6;
  }, [candles, currentPrice]);

  const priceRange = maxPrice - minPrice || 1;

  const getY = useCallback((val: number) => {
    return chartHeight - ((val - minPrice) / priceRange) * (chartHeight - 30) - 15;
  }, [minPrice, priceRange]);

  const candleGap = chartWidth / Math.max(candles.length, 1);
  const candleWidth = Math.max(4, Math.min(12, candleGap * 0.7));

  const linePoints = useMemo(() => {
    return candles.map((c, i) => {
      const x = i * candleGap + candleGap / 2;
      const y = getY(c.close);
      return `${x},${y}`;
    }).join(' ');
  }, [candles, candleGap, getY]);

  const spreadPoints = (currentPrice * 0.00012).toFixed(2);
  const rsiValue = (50 + Math.sin(currentPrice * 8) * 14).toFixed(1);

  if (!isMounted) {
    return (
      <div className="bg-[#0b1220] rounded-2xl p-5 text-white border border-slate-800 h-64 flex items-center justify-center">
        <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
      </div>
    );
  }

  return (
    <div className="bg-[#0b1220] rounded-2xl p-4 sm:p-5 text-white border border-slate-800 shadow-xl relative overflow-hidden">
      
      {/* 1. TOPO: PARÂMETROS FOREX */}
      <div className="flex items-center justify-between pb-3 border-b border-slate-800/80 gap-3">
        <div className="flex items-center space-x-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-black text-sm sm:text-base tracking-wide text-white">
                BMM/MZN
              </span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                Spot
              </span>
            </div>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
              <span className={`text-base sm:text-lg font-black font-mono tracking-tight transition-colors ${
                lastTickDir === 'up' ? 'text-emerald-400' : 'text-rose-400'
              }`}>
                {currentPrice.toFixed(2)}
              </span>
              <span className="text-[11px] font-bold text-emerald-400 font-mono">
                +2,84%
              </span>
              <span className="text-[10px] text-slate-400 font-mono px-1.5 py-0.5 bg-slate-900 rounded border border-slate-800">
                Spread: {spreadPoints} pts
              </span>
              <span className="text-[10px] text-slate-400 font-mono hidden xs:inline px-1.5 py-0.5 bg-slate-900 rounded border border-slate-800">
                Vol: 48.2K
              </span>
              <span className="text-[10px] text-blue-400 font-mono hidden sm:inline px-1.5 py-0.5 bg-slate-900 rounded border border-slate-800">
                RSI: {rsiValue}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-xs font-mono text-slate-300 bg-slate-900/80 px-2.5 py-1 rounded-lg border border-slate-800">
            <Clock className="w-3.5 h-3.5 text-amber-400" />
            <span>{maputoTime.timeFormatted}</span>
          </div>

          <div className="flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg border bg-slate-900/80 border-slate-800">
            <span className={`w-2 h-2 rounded-full ${
              maputoTime.isWeekend
                ? 'bg-rose-500'
                : isWindowActive
                  ? 'bg-emerald-400 animate-pulse'
                  : 'bg-amber-400'
            }`}></span>
            <span className={
              maputoTime.isWeekend
                ? 'text-rose-400'
                : isWindowActive
                  ? 'text-emerald-400'
                  : 'text-amber-400'
            }>
              {maputoTime.isWeekend ? 'Fechado' : isWindowActive ? '21h Aberta' : '21:00'}
            </span>
          </div>
        </div>
      </div>

      {/* 2. GRÁFICO TÉCNICO COM GRADE */}
      <div className="mt-3 bg-slate-950/70 rounded-xl border border-slate-800/80 p-3 relative overflow-hidden max-w-full w-full">
        
        <div className="flex flex-wrap items-center justify-between pb-2 mb-2 border-b border-slate-900 text-xs gap-2 max-w-full overflow-hidden">
          <div className="flex bg-slate-900 p-0.5 rounded-lg border border-slate-800 shrink-0 max-w-full">
            <button
              type="button"
              onClick={() => setChartType('candle')}
              className={`px-2.5 py-1 rounded font-bold transition cursor-pointer text-xs shrink-0 ${
                chartType === 'candle' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Velas
            </button>
            <button
              type="button"
              onClick={() => setChartType('line')}
              className={`px-2.5 py-1 rounded font-bold transition cursor-pointer text-xs shrink-0 ${
                chartType === 'line' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Linha
            </button>
          </div>

          <div className="flex space-x-1 bg-slate-900 p-0.5 rounded-lg border border-slate-800 font-mono text-xs">
            {(['M1', 'M5', 'M15', 'H1'] as const).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => handleTimeframeChange(tf)}
                className={`px-2 py-0.5 rounded font-bold transition cursor-pointer ${
                  timeframe === tf
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        <div className="relative w-full h-[210px] overflow-hidden select-none">
          <div className="absolute inset-0 flex flex-col justify-between pointer-events-none text-[10px] font-mono text-slate-700">
            <div className="border-b border-slate-900/60 pb-0.5 flex justify-between">
              <span>{maxPrice.toFixed(2)}</span>
            </div>
            <div className="border-b border-slate-900/40 pb-0.5 flex justify-between">
              <span>{((maxPrice + minPrice) / 2).toFixed(2)}</span>
            </div>
            <div className="flex justify-between pt-0.5">
              <span>{minPrice.toFixed(2)}</span>
            </div>
          </div>

          <svg
            className="w-full h-full"
            viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id="chartGradient21" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.3" />
                <stop offset="100%" stopColor="#0284c7" stopOpacity="0.0" />
              </linearGradient>
            </defs>

            {/* GRADE */}
            <g opacity="0.35">
              <line x1="0" y1={chartHeight * 0.2} x2={chartWidth} y2={chartHeight * 0.2} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1="0" y1={chartHeight * 0.4} x2={chartWidth} y2={chartHeight * 0.4} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1="0" y1={chartHeight * 0.6} x2={chartWidth} y2={chartHeight * 0.6} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1="0" y1={chartHeight * 0.8} x2={chartWidth} y2={chartHeight * 0.8} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />

              <line x1={chartWidth * 0.2} y1="0" x2={chartWidth * 0.2} y2={chartHeight} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1={chartWidth * 0.4} y1="0" x2={chartWidth * 0.4} y2={chartHeight} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1={chartWidth * 0.6} y1="0" x2={chartWidth * 0.6} y2={chartHeight} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
              <line x1={chartWidth * 0.8} y1="0" x2={chartWidth * 0.8} y2={chartHeight} stroke="#334155" strokeDasharray="3 3" strokeWidth="0.8" />
            </g>

            {/* VELAS */}
            {chartType === 'candle' && (
              <g>
                {candles.map((candle, i) => {
                  const x = i * candleGap + candleGap / 2;
                  const isBull = candle.close >= candle.open;
                  const color = isBull ? '#10b981' : '#ef4444';

                  const yHigh = getY(candle.high);
                  const yLow = getY(candle.low);
                  const yOpen = getY(candle.open);
                  const yClose = getY(candle.close);

                  const bodyTop = Math.min(yOpen, yClose);
                  const bodyHeight = Math.max(Math.abs(yClose - yOpen), 2);

                  return (
                    <g key={i}>
                      <line x1={x} y1={yHigh} x2={x} y2={yLow} stroke={color} strokeWidth="1.2" />
                      <rect x={x - candleWidth / 2} y={bodyTop} width={candleWidth} height={bodyHeight} fill={color} rx="1" />
                    </g>
                  );
                })}
              </g>
            )}

            {/* LINHA */}
            {chartType === 'line' && (
              <g>
                <polygon points={`0,${chartHeight} ${linePoints} ${chartWidth},${chartHeight}`} fill="url(#chartGradient21)" />
                <polyline fill="none" stroke="#38bdf8" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" points={linePoints} />
              </g>
            )}

            <line
              x1="0"
              y1={getY(currentPrice)}
              x2={chartWidth}
              y2={getY(currentPrice)}
              stroke={lastTickDir === 'up' ? '#10b981' : '#ef4444'}
              strokeWidth="1"
              strokeDasharray="3 3"
              opacity="0.8"
            />
          </svg>

          <div
            className={`absolute right-1 text-[10px] font-mono font-bold px-2 py-0.5 rounded text-white pointer-events-none transition-all duration-200 ${
              lastTickDir === 'up' ? 'bg-emerald-600' : 'bg-rose-600'
            }`}
            style={{
              top: `${Math.max(6, Math.min(chartHeight - 24, getY(currentPrice) - 10))}px`
            }}
          >
            {currentPrice.toFixed(2)}
          </div>
        </div>
      </div>

      {/* 3. BOTÕES COMPRAR (VERMELHO) E VENDER (VERDE) LADO A LADO */}
      <div className="grid grid-cols-2 gap-3 mt-4">
        <button
          type="button"
          onClick={() => handleExecuteOrder('buy')}
          disabled={isProcessingOrder}
          className="w-full py-4 px-4 rounded-xl font-black text-base sm:text-lg tracking-wider transition-all duration-150 cursor-pointer text-center bg-red-600 hover:bg-red-500 active:scale-[0.98] text-white shadow-lg shadow-red-600/30 disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {isProcessingOrder && processingSide === 'buy' ? (
            <span className="flex items-center justify-center gap-2">
              <RefreshCw className="w-5 h-5 animate-spin" />
              <span>{processingCountdown}s</span>
            </span>
          ) : (
            'Comprar'
          )}
        </button>

        <button
          type="button"
          onClick={() => handleExecuteOrder('sell')}
          disabled={isProcessingOrder}
          className="w-full py-4 px-4 rounded-xl font-black text-base sm:text-lg tracking-wider transition-all duration-150 cursor-pointer text-center bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-white shadow-lg shadow-emerald-600/30 disabled:opacity-60 disabled:cursor-not-allowed"
        >
          {isProcessingOrder && processingSide === 'sell' ? (
            <span className="flex items-center justify-center gap-2">
              <RefreshCw className="w-5 h-5 animate-spin" />
              <span>{processingCountdown}s</span>
            </span>
          ) : (
            'Vender'
          )}
        </button>
      </div>

      {isProcessingOrder && (
        <div className="mt-3 p-3 bg-slate-900/90 border border-slate-700/80 rounded-xl flex items-center justify-between text-xs animate-pulse">
          <div className="flex items-center gap-2 text-slate-200">
            <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
            <span className="font-bold">
              Executando Ordem de {processingSide === 'buy' ? 'COMPRA' : 'VENDA'} na Bolsa...
            </span>
          </div>
          <span className="font-mono font-black text-amber-300 bg-slate-950 px-2.5 py-0.5 rounded border border-slate-800">
            {processingCountdown}s
          </span>
        </div>
      )}

      {/* 4. MODAL DE RESULTADO: ORDEM ENCERRADA / CONCLUÍDA */}
      {orderModalResult.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in duration-200">
          <div className="bg-[#0f172a] border border-slate-800 rounded-3xl p-6 max-w-sm w-full relative shadow-2xl space-y-4">
            
            <button
              type="button"
              onClick={() => setOrderModalResult({ open: false, won: false, gain: 0, loss: 0, newBalance: 0, action: 'buy', ticket: '' })}
              className="absolute top-4 right-4 p-1.5 text-slate-400 hover:text-white rounded-lg bg-slate-800/80 transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="text-center space-y-2 mt-1">
              <div className={`w-14 h-14 rounded-2xl flex items-center justify-center mx-auto shadow-lg ${
                orderModalResult.won
                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                  : 'bg-rose-500/20 text-rose-400 border border-rose-500/40'
              }`}>
                {orderModalResult.won ? (
                  <CheckCircle className="w-7 h-7" />
                ) : (
                  <TrendingDown className="w-7 h-7" />
                )}
              </div>

              <h3 className="text-lg font-black text-white">
                {orderModalResult.won ? 'Ordem Concluída' : 'Ordem Encerrada'}
              </h3>
              
              <p className="text-xs text-slate-400 font-mono">
                {orderModalResult.ticket}
              </p>
            </div>

            <div className="bg-slate-950 p-4 rounded-2xl border border-slate-900 space-y-2.5 text-xs font-mono">
              <div className="flex justify-between items-center text-slate-400">
                <span className="font-sans font-medium">Tipo de Ordem:</span>
                <span className={`px-2.5 py-0.5 rounded font-bold font-sans text-xs ${
                  orderModalResult.action === 'buy'
                    ? 'bg-red-500/20 text-red-400 border border-red-500/30'
                    : 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                }`}>
                  {orderModalResult.action === 'buy' ? 'COMPRA' : 'VENDA'}
                </span>
              </div>

              <div className="flex justify-between items-center pt-2 border-t border-slate-900">
                <span className="font-sans font-medium text-slate-400">Resultado:</span>
                <span className={`text-sm font-black font-mono ${
                  orderModalResult.won ? 'text-emerald-400' : 'text-rose-400'
                }`}>
                  {orderModalResult.won
                    ? `+${orderModalResult.gain.toFixed(2)} MT`
                    : `-${orderModalResult.loss.toFixed(2)} MT`}
                </span>
              </div>

              <div className="flex justify-between items-center pt-2 border-t border-slate-900 text-white font-bold">
                <span className="font-sans font-medium text-slate-300">Novo Saldo:</span>
                <span className="text-sm font-black font-mono text-white">
                  {orderModalResult.newBalance.toLocaleString('pt-MZ', { minimumFractionDigits: 2 })} MT
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setOrderModalResult({ open: false, won: false, gain: 0, loss: 0, newBalance: 0, action: 'buy', ticket: '' })}
              className="w-full py-3 rounded-xl font-black text-xs uppercase tracking-wider bg-slate-800 hover:bg-slate-700 text-white cursor-pointer transition shadow-md"
            >
              OK
            </button>

          </div>
        </div>
      )}

      {/* Modal TapRise apenas para avisos críticos (Margem Insuficiente ou Fim de Semana) */}
      <TapRiseModal
        isOpen={Boolean(modalNotice?.isOpen)}
        title={modalNotice?.title || 'Aviso'}
        description={modalNotice?.description}
        confirmText="Entendido"
        showCancel={false}
        variant={modalNotice?.variant || 'info'}
        onConfirm={() => setModalNotice(null)}
        onCancel={() => setModalNotice(null)}
      />

    </div>
  );
}