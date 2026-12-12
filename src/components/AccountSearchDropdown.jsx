import React, { useState, useEffect, useRef, useMemo } from 'react';
import { db } from '../firebase';
import { collection } from 'firebase/firestore';
import { getDocsCached, CACHE_KEYS } from '../utils/firestoreCache';

// Names come from the shared accounts cache (usually no server read), read again each time
// the list opens — so an account renamed by Tally sync shows its new name without a reload.
// Each item: { name, earlier: lowercase names from before a Tally rename }
const fetchAllAccountNames = async () => {
    const snap = await getDocsCached(collection(db, 'accounts'), CACHE_KEYS.accounts);
    const byLower = new Map();
    snap.forEach(d => {
        const data = d.data();
        const name = (data.name || '').trim();
        if (!name) return;
        const lower = name.toLowerCase();
        const item = byLower.get(lower) || { name, earlier: [] };
        (data.previousNames || []).forEach(p => {
            const k = (p || '').trim().toLowerCase();
            if (k && k !== lower && !item.earlier.includes(k)) item.earlier.push(k);
        });
        byLower.set(lower, item);
    });
    return [...byLower.values()].sort((a, b) => a.name.localeCompare(b.name));
};

// Kept for callers that clear it after an import (the shared cache handles freshness now)
export const invalidateAccountNamesCache = () => {};

export default function AccountSearchDropdown({ value, onChange, placeholder = "Search account...", className = "" }) {
    const [allNames, setAllNames] = useState([]);
    const [isOpen, setIsOpen] = useState(false);
    const [inputValue, setInputValue] = useState(value || '');
    const containerRef = useRef(null);
    const inputRef = useRef(null);

    const loadNames = () => { fetchAllAccountNames().then(setAllNames).catch(() => {}); };
    useEffect(loadNames, []);

    // Sync external value changes
    useEffect(() => {
        setInputValue(value || '');
    }, [value]);

    // Close dropdown on outside click
    useEffect(() => {
        const handleClickOutside = (e) => {
            if (containerRef.current && !containerRef.current.contains(e.target)) {
                setIsOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const filtered = useMemo(() => {
        if (!inputValue) return allNames;
        const lower = inputValue.toLowerCase();
        // an earlier name (before a Tally rename) finds the account under its new name
        return allNames.filter(a => a.name.toLowerCase().includes(lower) || a.earlier.some(e => e.includes(lower)));
    }, [allNames, inputValue]);

    const handleInputChange = (e) => {
        const val = e.target.value;
        setInputValue(val);
        setIsOpen(true);
        onChange(val);
    };

    const handleSelect = (name) => {
        setInputValue(name);
        onChange(name);
        setIsOpen(false);
    };

    const handleFocus = () => {
        loadNames();
        setIsOpen(true);
    };

    const handleClear = () => {
        setInputValue('');
        onChange('');
        setIsOpen(false);
        inputRef.current?.focus();
    };

    return (
        <div ref={containerRef} className={`relative ${className}`}>
            <div className="relative">
                <input
                    ref={inputRef}
                    type="text"
                    value={inputValue}
                    onChange={handleInputChange}
                    onFocus={handleFocus}
                    placeholder={placeholder}
                    className="w-full px-4 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm transition-colors pr-8 text-gray-800 font-medium placeholder-gray-400"
                />
                {inputValue && (
                    <button
                        onClick={handleClear}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-lg font-bold flex items-center justify-center w-6 h-6 rounded-full hover:bg-gray-100 transition"
                        title="Clear"
                    >
                        ×
                    </button>
                )}
            </div>
            {isOpen && (
                <div className="absolute z-50 w-full mt-1.5 bg-white border border-gray-100 rounded-xl shadow-xl max-h-60 overflow-y-auto overflow-x-hidden p-1">
                    {filtered.length === 0 ? (
                        <div className="px-3 py-3 text-sm text-gray-500 text-center font-medium">No accounts found</div>
                    ) : (
                        filtered.map(({ name, earlier }) => (
                            <button
                                key={name}
                                onClick={() => handleSelect(name)}
                                title={earlier.length ? `Earlier: ${earlier.join(', ')}` : undefined}
                                className={`block w-full text-left px-3 py-2 text-sm rounded-lg transition-colors ${
                                    name === inputValue ? 'bg-blue-50 text-blue-700 font-bold' : 'text-gray-700 hover:bg-gray-50 font-medium'
                                }`}
                            >
                                {name}
                            </button>
                        ))
                    )}
                </div>
            )}
        </div>
    );
}
