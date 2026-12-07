/* ===================================================
   설정 파일 — API 키 및 좌표 설정
   =================================================== */

const CONFIG = {
  API_KEY: '',
  NX: 96, NY: 76,
  LOCATION_NAME: '대저2동',
  AIRPORT_NAME:  '김해공항',
  DEPARTMENT:    '토목부',
  SHOW_DAM: true,
};

/* localStorage → 기본 내장키 순으로 로드. 이 사이트는 GitHub Pages 정적 호스팅만으로
   서비스되고 /config를 응답할 백엔드 서버가 없어서, 예전에 로컬 서버 연동을 염두에 두고
   남겨뒀던 /config 조회(항상 404로 끝나 매 접속마다 콘솔에 오류만 남겼음)를 제거했다. */
CONFIG.ready = Promise.resolve().then(() => {
  CONFIG.API_KEY  = localStorage.getItem('kma_api_key') || _DEFAULT_KEY;
  CONFIG.SHOW_DAM = localStorage.getItem('show_dam') !== 'hide';
});
