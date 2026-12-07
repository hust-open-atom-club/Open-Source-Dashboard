import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ClubPRList from '../src/components/ClubPRList';
import '../src/index.css';

export default function Fixture() {
    const [refreshToken, setRefreshToken] = useState(0);
    return <main className="min-h-screen bg-gray-950 p-4 text-white md:p-8">
        <button onClick={() => setRefreshToken(n => n + 1)}>全局刷新测试</button>
        <ClubPRList refreshToken={refreshToken} />
    </main>;
}
createRoot(document.getElementById('root')).render(<React.StrictMode><Fixture /></React.StrictMode>);
